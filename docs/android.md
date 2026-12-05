# Android (tablet) build

Lyrica builds as an Android APK with Tauri 2's mobile support. The same
`crates/desktop` crate is compiled as a `cdylib` (`lyrica_lib`) that the
generated Kotlin activity loads; the frontend is the unchanged `web/` build.

Status: works on a real tablet (Lenovo Idea Tab TB336FU, Android 16, arm64)
and the Android 15 tablet emulator: library folder picking and scanning,
tags, opening `.mscz` scores, rendering, and piano playback in sync with the
cursor. Memory: ~520MB PSS, ~280MB of it the decoded soundfont.

**Test audio with a release build.** A debug build can't render audio fast
enough on a tablet CPU: the stream underruns constantly and notes come out
chopped to their attacks, which sounds like a glockenspiel instead of a
piano. Release builds play cleanly (0 underruns).

## Toolchain (user-local, nothing system-wide)

| What | Where |
| --- | --- |
| JDK 21 (Temurin) — the system JDK 25 is too new for the Android Gradle Plugin | `~/Android/jdk21` |
| Android SDK (cmdline-tools, platform-tools, platform 36, build-tools 36.1) | `~/Android/Sdk` |
| NDK 29 | `~/Android/Sdk/ndk/29.0.14206865` |
| Emulator + `system-images;android-35;google_apis;x86_64`, AVD `lyrica_tablet` | `~/Android/Sdk`, `~/.android/avd` |
| Rust targets `aarch64/armv7/i686/x86_64-linux-android` | rustup |

The Justfile's `android_env` points `JAVA_HOME`/`ANDROID_HOME`/`NDK_HOME` there
(override with `JAVA_HOME_ANDROID`, `ANDROID_HOME`, `NDK_HOME`).

```
just android-build                    # release APK, arm64 (real tablets) — use this on devices
just android-build aarch64 --debug    # debug build: UI work only, audio stutters
just android-build x86_64 --debug     # for the emulator
just android-dev                      # live-reload on a connected device
```

APKs land in `crates/desktop/gen/android/app/build/outputs/apk/universal/`.
Install with `adb install -r <apk>`.

Emulator (headless works; KVM is available):

```
~/Android/Sdk/emulator/emulator -avd lyrica_tablet -no-window -no-audio -gpu swiftshader_indirect
```

## Launcher icon

The icons in `gen/android/app/src/main/res/mipmap-*` are generated from the
desktop icon (`crates/desktop/icons/icon.png`, the hat) by `just android-icons`
— re-run it after changing the logo. Android 8+ uses the adaptive icon
(`mipmap-anydpi-v26/`: the hat as foreground over the solid
`ic_launcher_background` colour); Android 7 uses the pre-composited
`ic_launcher.png`/`ic_launcher_round.png`. `cargo tauri android init` would
regenerate Tauri's default icons — don't re-run it over the committed project.

## Signing a release APK

Without a key the release APK is signed with the local debug key
(`~/.android/debug.keystore`): fine to sideload on your own tablet, not for
distribution — and an APK signed with a different key can't be installed over
it without uninstalling (which wipes markers/ratings). For a real release,
create a key once and keep it safe (losing it means users must uninstall to
update):

```
~/Android/jdk21/bin/keytool -genkey -v -keystore ~/Android/lyrica-release.jks \
  -keyalg RSA -keysize 4096 -validity 10000 -alias lyrica
```

then `crates/desktop/gen/android/keystore.properties` (git-ignored):

```
storeFile=/home/<you>/Android/lyrica-release.jks
storePassword=...
keyAlias=lyrica
keyPassword=...
```

### In the release workflow

`release.yml`'s `build-android` job builds the arm64 APK and publishes it as
`Lyrica_<version>_arm64.apk` next to the `.deb`/AppImage (covered by
`SHA256SUMS.txt`). It signs with the same key, from four repository secrets,
and fails without them rather than publish an APK that can't update the last
one:

| Secret | Value |
| --- | --- |
| `ANDROID_KEYSTORE_BASE64` | `base64 -w0 lyrica-release.jks` |
| `ANDROID_KEYSTORE_PASSWORD` | the store password |
| `ANDROID_KEY_ALIAS` | `lyrica` |
| `ANDROID_KEY_PASSWORD` | the key password |

Users install it by allowing "Install unknown apps" for their browser or file
manager. There's no in-app updater on Android: a new version is installed
over the old one the same way (data is kept, as long as the key is the same).

## What's different on Android

- **Entry point**: `src/lib.rs` holds `run()` (`#[tauri::mobile_entry_point]`);
  `src/main.rs` just calls it on desktop.
- **Audio**: cpal's Android backend is oboe (C++). Nothing links the NDK's C++
  runtime for it, so `build.rs` links `c++_static`/`c++abi` — without that the
  app dies at `System.loadLibrary` ("cannot locate symbol `__cxa_pure_virtual`").
- **Soundfont**: bundled resources are APK assets; `resource_dir()` is an
  `asset://localhost/` URI that only `tauri-plugin-fs` can read (it copies the
  asset into the cache dir). `lib.rs` loads it through `FsExt`.
- **Library folder**: `tauri-plugin-dialog` has no folder picker on Android,
  and scoped storage blocks plain path access. `storage.rs` +
  `gen/android/.../StoragePlugin.kt` ask for "All files access"
  (`MANAGE_EXTERNAL_STORAGE`) and pick a folder with the system document-tree
  picker (opened at the current library folder or Documents; the storage
  root itself can't be picked), converted back to a `/storage/...` path — so `mp_core::library`'s
  scan and `readFile(path)` work unchanged. Fine for sideloading; Google Play
  only allows that permission for file-manager-like apps, so a Play release
  would need a SAF-based (content URI) library instead.
- **Updater**: compiled out (`mp-core`'s `updater` feature is desktop-only);
  the commands exist but return an error, which the update chip only logs.
- **OMR**: Audiveris can't run on Android, so PDFs always use the `cv-barline`
  scan (`omr_available` is false — no code change needed).
- **Edge-to-edge**: Android 15+ forces it and the WebView reports no safe-area
  insets, so `MainActivity.kt` pads the content root by the system bars.

`crates/desktop/gen/android/` is committed (it holds `MainActivity.kt`,
`StoragePlugin.kt`, the manifest permissions and the signing config); it was
created by `cargo tauri android init`. Its own `.gitignore` keeps build output,
`jniLibs` and generated sources out.

## Known gaps / next steps

- Device connection: enable Developer options, then *USB debugging* inside it
  (separate switch), and accept the "Allow USB debugging?" prompt.
- Touch: the UI is mouse-first (hover tooltips, drag-to-select a loop). Loop
  selection by touch-drag and larger hit targets need checking.
- Title text of a MuseScore 2.x score ("Flowering Night") rendered some letters
  as music glyphs (`o`->`°`, `h`->`♮`). The text is drawn by webmscore's wasm
  as paths, so this is probably not Android-specific — compare on desktop.
- Opening single files outside the library (the file picker returns
  `content://` URIs) isn't wired up; only the library is.
- Only arm64 is built; 32-bit-only devices (some budget tablets) can't install it.
