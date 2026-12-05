# Lyrica dev tasks.

# MuseScore_General.sf3 v0.2.0 (MIT, see assets/MuseScore_General_License.md),
# from MuseScore's own mirror. Ogg-compressed samples (~40MB); oxisynth
# decodes them at load time.
soundfont_url := "https://ftp.osuosl.org/pub/musescore/soundfont/MuseScore_General/MuseScore_General.sf3"
soundfont_sha256 := "5b85b6c2c61d10b2b91cddd41efcce7b25cd31c8271d511c73afafbef20b6fa3"

# Noto Sans JP, extracted from Google/Adobe's Noto CJK release zip. webmscore's
# bundled fonts (Edwin/FreeSerif/FreeSans/MuseJazz/mscore) have zero CJK glyph
# coverage — titles/lyrics containing Japanese/Chinese/Korean text render as
# completely blank — and unlike desktop MuseScore (which falls back to the host
# OS's font-fallback via Qt/fontconfig), webmscore's sandboxed WASM build can't
# substitute a system font on its own. webmscore's `WebMscore.load()` has a
# `fonts` param made exactly for this: extra font files loaded into its virtual
# filesystem. Confirmed empirically this font fixes rendering (see
# during development).
cjk_font_url := "https://github.com/notofonts/noto-cjk/releases/download/Sans2.004/16_NotoSansJP.zip"

# Running `just` with no recipe name lists everything (default Justfile convention).
default:
    @just --list

# Fetch the GM soundfont used for audio playback (not committed to git — it's ~40MB).
fetch-soundfont:
    #!/usr/bin/env bash
    set -euo pipefail
    mkdir -p assets
    dest="assets/MuseScore_General.sf3"
    if [ -f "$dest" ]; then
        echo "already present: $dest"
        exit 0
    fi
    echo "fetching MuseScore_General.sf3 from {{soundfont_url}}..."
    curl -fL -o "$dest.part" "{{soundfont_url}}"
    echo "{{soundfont_sha256}}  $dest.part" | sha256sum -c -
    mv "$dest.part" "$dest"
    echo "saved to $dest"

# Fetch the CJK font used so webmscore can render Japanese/Chinese/Korean
# title/lyric text (not committed to git — ~4.5MB).
fetch-cjk-font:
    #!/usr/bin/env bash
    set -euo pipefail
    mkdir -p web/public/vendor/fonts
    dest="web/public/vendor/fonts/NotoSansJP-Regular.otf"
    if [ -f "$dest" ]; then
        echo "already present: $dest"
        exit 0
    fi
    tmpdir=$(mktemp -d)
    trap 'rm -rf "$tmpdir"' EXIT
    echo "fetching NotoSansJP from {{cjk_font_url}}..."
    curl -fL -o "$tmpdir/font.zip" "{{cjk_font_url}}"
    unzip -j -o "$tmpdir/font.zip" "NotoSansJP-Regular.otf" -d "web/public/vendor/fonts"
    echo "saved to $dest"

# Run the full test suite: Rust (audio tests skip gracefully without a soundfont) and the frontend's unit tests.
test: web-test
    cargo test --workspace

# Typecheck + run the web/ frontend's unit tests (`web/tests/`).
web-test:
    cd web && npm test

# Typecheck + build the web/ frontend.
web-build:
    cd web && npx tsc -b && npx vite build

# Run the desktop app in dev mode (hot-reloading frontend).
dev:
    cargo tauri dev

# Install a hidden .desktop entry + icon under ~/.local/share so dev builds get
# the app icon. Wayland has no per-window icon API: the compositor matches the
# window's app_id ("lyrica", the binary name) to lyrica.desktop, and shows its
# generic fallback (KDE: the Wayland "W") when there is none. The .deb ships its
# own entry, so this is only needed when running unpackaged binaries.
install-dev-desktop:
    install -Dm644 crates/desktop/icons/128x128.png ~/.local/share/icons/hicolor/128x128/apps/lyrica.png
    install -Dm644 crates/desktop/icons/icon.png ~/.local/share/icons/hicolor/512x512/apps/lyrica.png
    printf '%s\n' '[Desktop Entry]' 'Type=Application' 'Name=Lyrica' 'Exec=lyrica' 'Icon=lyrica' 'NoDisplay=true' > ~/.local/share/applications/lyrica.desktop
    -gtk-update-icon-cache -q -t ~/.local/share/icons/hicolor
    -kbuildsycoca6 --noincremental

# Build a debug desktop binary without packaging installers.
build-debug:
    cargo tauri build --debug --no-bundle

# Build a release (production) desktop binary without packaging installers — rules out dev-server-only behavior.
build-release:
    cargo tauri build --no-bundle

# Build the release installers: a .deb and an .AppImage, in target/release/bundle/.
# Fetches the soundfont (bundled as a resource) and CJK font (bundled into the
# frontend) first, both no-ops when already present.
release: fetch-soundfont fetch-cjk-font
    cargo tauri build --bundles deb,appimage
    @echo
    @echo "Release bundles:"
    @ls -1sh target/release/bundle/deb/*.deb target/release/bundle/appimage/*.AppImage

# Android toolchain (see docs/android.md). Defaults match a user-local install
# under ~/Android; override with the usual env vars.
android_env := 'export JAVA_HOME="${JAVA_HOME_ANDROID:-$HOME/Android/jdk21}" ANDROID_HOME="${ANDROID_HOME:-$HOME/Android/Sdk}"; export NDK_HOME="${NDK_HOME:-$(ls -d "$ANDROID_HOME"/ndk/* | sort -V | tail -1)}"; export PATH="$JAVA_HOME/bin:$PATH"'

# `target` is aarch64 (real devices) or x86_64 (the emulator); pass `--debug`
# as `mode` for a debug-signed build that installs as-is. Release APKs are
# signed only when crates/desktop/gen/android/keystore.properties exists.
# Build an Android tablet APK (see docs/android.md).
android-build target="aarch64" mode="": fetch-soundfont fetch-cjk-font
    #!/usr/bin/env bash
    set -euo pipefail
    {{android_env}}
    cd crates/desktop && cargo tauri android build --apk --target {{target}} {{mode}}
    ls -1sh gen/android/app/build/outputs/apk/universal/*/*.apk

# Regenerate the Android launcher icons (crates/desktop/gen/android/.../mipmap-*) from crates/desktop/icons/icon.png. Needs Pillow.
android-icons:
    python3 scripts/android_icons.py

# Run the app on a connected device/emulator with the frontend dev server.
android-dev:
    #!/usr/bin/env bash
    set -euo pipefail
    {{android_env}}
    cd crates/desktop && cargo tauri android dev

# Run everything a release depends on, locally, BEFORE pushing a version tag:
# version consistency (release.yml's `prepare`), the same checks as ci.yml
# (fmt, clippy, tests, web, landing page, workflow lint), then the real bundle
# builds (`just release`, `just android-build`). A pushed tag that fails CI burns the version number.
preflight:
    #!/usr/bin/env bash
    set -euo pipefail
    cargo_v=$(grep -m1 '^version' Cargo.toml | sed -E 's/.*"([^"]+)".*/\1/')
    tauri_v=$(jq -r .version crates/desktop/tauri.conf.json)
    web_v=$(jq -r .version web/package.json)
    echo "versions: Cargo.toml=$cargo_v tauri.conf.json=$tauri_v web/package.json=$web_v"
    if [ "$cargo_v" != "$tauri_v" ] || [ "$cargo_v" != "$web_v" ]; then
        echo "version mismatch" >&2; exit 1
    fi
    if git ls-remote --exit-code --tags origin "refs/tags/v$cargo_v" >/dev/null 2>&1; then
        echo "tag v$cargo_v already exists on origin; bump the version" >&2; exit 1
    fi
    just fetch-soundfont fetch-cjk-font
    cargo fmt --all -- --check
    cargo clippy --workspace --all-targets -- -D warnings
    cargo test --workspace
    (cd web && npm ci && npx tsc -b && npm test && npx vite build)
    # The Dockerfile runs `npm ci && npm run build` on a current node:22 (host node may be too old for Astro).
    docker build -t lyrica-site:preflight site/
    docker run --rm -v "$PWD:/repo" -w /repo rhysd/actionlint:1.7.7
    just release
    # release.yml also builds the APK (with the real key; locally it's signed
    # with the debug key, which is enough to prove it builds).
    just android-build aarch64
    if [ -n "$(git status --porcelain)" ]; then
        echo "working tree is dirty; commit everything before tagging:" >&2
        git status --short >&2; exit 1
    fi
    echo "preflight OK for v$cargo_v"
