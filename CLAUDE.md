# Lyrica

A sheet-music practice app that opens existing MuseScore `.mscz` files (like a PDF reader, not an editor) with practice helpers: loop selection, markers, speed control, metronome, pieces index.

## Toolchain

`node`/`cargo` are managed via `nvm`/`rustup`, sourced only in `~/.bashrc`. Non-login shells won't have them on `PATH` — use `bash -lc '...'` or a login shell.

Run `just` with no arguments to list all dev recipes (build, test, dev server, soundfont fetch).

## Workspace layout

- `crates/core` — shared Rust logic (score version-sniffing, timeline construction, audio synth). No `tauri::`/`axum::` imports — both shells are thin adapters over this.
- `crates/desktop` — Tauri 2 shell. Thin `#[tauri::command]` wrappers over `crates/core::api`.
- `crates/server` — axum shell (placeholder, not yet built).
- `crates/cv-barline` — PDF-mode barline-detection assist (classical CV, no ML).
- `site/` — the static landing page (Astro), built into a Docker image. Independent of the app.
- `web/` — Vite + TypeScript frontend, shared by both the Tauri webview and (eventually) axum's static serving. webmscore and all score/PDF rendering happens here; Rust never parses `.mscz`/MIDI directly.

## Soundfont

The app needs a GM soundfont for audio playback, fetched on demand (not committed to git — ~40MB):

```
just fetch-soundfont
```

This pulls MuseScore's own `MuseScore_General.sf3` into `assets/` (sha256-pinned in the Justfile). It's played by `oxisynth`, which supports SF2 modulators and Ogg-compressed `.sf3`. **Don't switch back to `rustysynth`**: it discards modulators (`pmod`/`imod` chunks are parsed and thrown away), which makes MuseScore's soundfont sound quiet and bass-only, and it can't load `.sf3` at all.

The `.sf3` is decoded to raw samples at load time: ~2s on a desktop CPU, and the decoded samples take ~250MB of RAM. The desktop shell loads it on a background thread (`AudioState::load_soundfont_in_background`); playback before it finishes is silent apart from metronome clicks.

oxisynth's AllNotesOff respects the sustain pedal, so `Player` lifts the pedal around it on pause/seek/loop-wrap (`release_all_notes`) — otherwise pedalled notes keep ringing.

## Updates

`web/src/updates.ts` (`Updates`) is the one update model: `main.ts` checks GitHub's `releases/latest` **once per launch**, silently (failures only hit the console), and nothing installs until the user clicks. Two views share it: the library's small non-modal "Lyrica X.Y.Z is available" chip bottom-right (`web/src/views/UpdateNotice.ts`, no dialogs/toasts) and the Updates card in Settings (check again, install, restart), plus a dot on the settings cog. `crates/core/src/updater/` (behind the `updater` feature, enabled by the desktop crate) holds all the logic; `crates/desktop/src/updates.rs` is the thin Tauri wrapper (`check_for_update`, `install_update` streaming progress over a `Channel`, `restart_app`).

How it installs depends on `Install::detect()`: an AppImage (`$APPIMAGE`) is downloaded next to itself and atomically renamed over; a `.deb` (exe under `/usr/`, not `/usr/local/`) is downloaded and installed with `pkexec apt-get install` (polkit password dialog — a GUI has no tty for sudo). Anything else (`cargo run`, `/usr/local/bin`) has no release artifact to update from, so the chip just opens the release page. Every download is verified against the release's `SHA256SUMS.txt` and refused without one. Both depend on `release.yml`: the asset names are Tauri's `Lyrica_<version>_amd64.{AppImage,deb}`, and the running version is `CARGO_PKG_VERSION`, which `release.yml`'s `prepare` job already requires to equal the tag — keep both in sync if the release job changes.

## Android

`just android-build [aarch64|x86_64] [--debug]` builds a tablet APK from the same crate (`lyrica_lib`, a `cdylib` on Android). The toolchain (JDK 21, SDK, NDK) is user-local under `~/Android`; `crates/desktop/gen/android/` is the committed Gradle project with the hand-written `MainActivity.kt` (edge-to-edge insets) and `StoragePlugin.kt` (library folder access). Platform differences — oboe's libc++ link, soundfont via `FsExt`, "All files access", no updater/OMR — and the signing setup are in `docs/android.md`.

## UI conventions (`web/`)

- Icons are inline SVG from `web/src/icons.ts` (`icon('play')`, Material glyphs on a 24px grid, `currentColor`) — no emoji or unicode-glyph icons. Add new glyphs there.
- Styles: `theme.css` (tokens + base controls), `app.css` (shell/page area), `components.css` (shared controls, toolbar, chips, tab bar), `library.css` (the library screen), `settings.css` (the settings screen), imported in that order (`main.ts`) — rules rely on it. Colors come only from theme tokens, in all three themes.
- Solid accent (`button.primary`) is for the one primary action in a region (Play, "Choose folder" on a fresh install). Toggles and the selected segment use the tonal `.active` state. Related controls share a `.tool-group` pill; one-of-N choices use `.seg-btn`.
- The practice toolbar is two rows: `.appbar` (pieces drawer toggle, title, rating, status chips, zen) and `.controlbar` (grouped controls, hidden when no file is open). `#status` is for errors only; the file name is `#piece-title`. `PracticeToolbar` owns its markup and reports clicks through `ToolbarActions`; `PracticeView` drives it with `set*` calls — it keeps no practice state.
- `PracticeView` is the controller (tabs, opening, selection/loop, playback); its parts live in `web/src/views/practice/`: `tab-state.ts` (tab types), `timing.ts` (pure loop/seek/tempo maths), `PdfPageDisplay.ts` (a PDF's single/book/scroll display and its measure points — the counterpart of `render/PageView`/`BookPageView`/`ScrollPageView`; both implement `PageNavigator`), `Playhead.ts` (head marker, playing-measure box, cursors), `PracticeToolbar.ts`, `score-loading.ts`, `pdf-measures.ts`, `file-drop.ts`.
- All `localStorage` access goes through `web/src/prefs.ts` (keep existing keys — renaming one resets that setting). All Rust calls go through `web/src/api-client.ts`; a command taking a single file's bytes uses `invokeBytes` (raw request body, read with `payload_bytes` in `commands.rs`), never a JSON number array.
- Frontend unit tests are in `web/tests/` (`just web-test`): pure logic only, no test framework — Vite bundles each `*.test.ts` and Node's `node:test` runs it.
- Library tags are derived, never stored: a sheet's tags are its first two folders below the library root (`web/src/library-tags.ts`), shown in the left `TagRail` (OR-combined). Any active search/tag/level filter switches `FolderTree` from the tree to a flat result list and hides Pinned/Recent.
- Touch input on the sheet is `web/src/views/practice/touch-gestures.ts` (maths in `gesture-math.ts`): swipe turns pages (single/book mode, only once the page can't pan further that way), pinch zooms (CSS-transform preview, one `setZoom` on release), long-press-then-drag selects a loop. The overlays are mouse-only by design — taps arrive as the browser's compat mouse events, and the long-press drag is replayed as synthetic `mousedown`/`mousemove`/`mouseup`, so a new overlay gets touch for free if it handles mouse. `.page-area` is `touch-action: pan-x pan-y` so native one-finger panning stays but pinch is ours.
- The sidebar column only exists for multi-piece scores, as a drawer (`#pieces-btn` in the appbar, closed by default, remembered in `lyrica.piecesDrawerOpen`): `#app.no-sidebar` whenever it's absent or closed, `#app.pieces-open` when open (`PracticeView.showPiecesDrawer`). On narrow screens it overlays the page and closes after a jump.
- Settings is its own route (`#/settings`, `web/src/views/SettingsView.ts`): theme, wide-layout page width, updates, version. Its cog (`SettingsButton.ts`) is fixed top-right on every screen, so `.appbar`/`.library-header` keep `--corner-button-space` free on the right; the theme switch lives only there.

## Opening a score (speed)

A long score (a full-OST `.mscz`) is slow to open, worst on Android, where webmscore's wasm runs ~5x slower than in desktop Chromium on the same CPU: the old-format conversion (load → `saveMsc` → load) and above all the MIDI export (`saveMidi`, ~17s for TH08's OST on a desktop-class CPU in the WebView). `PracticeView.openMsczBytes` therefore:

- hashes the file *first* (an already-open file just switches tab; the hash keys the cache);
- caches the engine-ready bytes (after a conversion/wide re-flow) and the MIDI in IndexedDB (`web/src/score-cache.ts`, keyed by app version + file hash + layout, capped, every failure swallowed) — a repeat open skips both;
- without a cached MIDI, shows the score after the first page and builds playback in the background (`preparePlayback`): Play is disabled with a "Preparing playback…" chip, the next pages are prefetched first because webmscore's worker runs one job at a time (a page render would otherwise queue behind the export), and the result is dropped if the tab was closed or its score replaced (wide toggle restarts it). A restored session's head position waits in `pendingPosition`.

## MusicXML

`.musicxml`/`.mxl`/`.xml` are imported by webmscore itself (`WebMscore.load('mxl'|'musicxml', …)`), then immediately re-saved as `.mscz` via the same path as the old-format upgrade in `PracticeView.openMsczBytes`. Everything downstream (timeline, staff/measure layout, pieces) then sees a normal native `.mscz` — Rust never parses MusicXML. The format is sniffed from the bytes (`scoreFormatOf`), since exporters save zipped MusicXML as `.xml`; the library scan likewise only takes `.xml` files whose content is MusicXML (`is_musicxml_content`). Differences from `.mscz`: no `adapt_score_for_engine` (nothing to rewrite), and pieces are detected from the converted bytes, not the original. webmscore only builds a title frame from the file's `<credit>`s, so a file whose credits hold no title (or only a subtitle) would show none: `relayout_score` gets the work title (or the file name) and `score_frames::ensure_title_frame` adds it, wrapped to the printable width and shrunk if long, since frame text never wraps.

## Wide layout

The wide-layout toggle (`#wide-layout-btn`, `.mscz`/MusicXML tabs, desktop only) re-flows a score onto a landscape page (16:10 by default, `page_layout::DEFAULT_WIDE_ASPECT`; the user sets 1.0–2.5 in Settings, `lyrica.wideAspect`, and an open wide tab re-flows to it when shown again) so each system holds ~2.5x the measures, instead of the engraved portrait page. webmscore has no layout API, so `crates/core/src/page_layout.rs` (`relayout`, the `relayout_score` command, options in a `lyrica-relayout-options` header) rewrites `pageWidth`/`pagePrintableWidth` (and strips manual line/page `LayoutBreak`s) in the `.mscz` bytes before load; the original layout is just the unmodified bytes. The engine ignores the page style in files from MuseScore 4.1+ (`fileVersion` 450) — it only honours it in its own 400 re-save, so `loadEngineScore` (`web/src/views/practice/score-loading.ts`) always goes load → `saveMsc` → relayout → load when wide. Toggles that rebuild the page (wide, book, scroll) are serialised in `PracticeView.queueLayoutChange` — interleaved rebuilds left stale pages in the scroll strip. Toggling reloads the score from `originalBytes` and rebuilds the timeline (cursor boxes are page positions; times and elids don't change); the choice is remembered in `localStorage` (`lyrica.wideLayout`) for newly opened scores. Markers are page positions, so a wide tab stores them under `<hash>-wide`, separate from the normal layout's.

Each piece of a multi-piece score starts a new page (`score_frames::add_piece_page_breaks`: a page break on the element before each title frame), in every layout: `adapt_for_engine` adds them for native files, `relayout` after every re-save (wide strips the engraved breaks, so it puts these back). Section breaks are left alone — they drive section pauses and jumps.

## OMR (PDF measure detection)

PDF measures come from [Audiveris](https://github.com/Audiveris/audiveris) when it's installed (`$LYRICA_AUDIVERIS`, `/opt/audiveris/bin/Audiveris` from its `.deb`, or `PATH`) — never bundled (~190MB, own JRE). `crates/core/src/omr.rs` runs it in batch mode on a copy of the PDF and reads measure boxes from the saved `.omr` project (`sheet#N/sheet#N.xml`: `<stack left right>` per measure, staff-line `<point y>`s per `<system>`), as page fractions; the exported MusicXML is kept in `pdfs/<hash>/omr/` for a future playback feature. `scanPdfMeasures` (`web/src/views/practice/pdf-measures.ts`) turns boxes into one `CalibrationPoint` per measure (left edge) and falls back to the `cv-barline` scan when Audiveris is missing, fails, finds nothing, or the tab has no file path (drag-dropped). Runs are queued one at a time (~1GB RAM, ~5s/page). Background and accuracy numbers: `docs/omr-investigation.md`.

## Known gotchas

- **webmscore in Node vs. browser**: webmscore 1.2.1's Node-targeted glue code breaks under Node 22 (read-only `navigator`, global `fetch` misdetection) — it should never be needed in `web/` itself, which always runs in a real browser or Tauri webview.
- **webmscore in Vite**: vendored as two parts — `web/public/vendor/webmscore/` (the runtime `.mjs`/`.wasm`/`.data`, served byte-identical via Vite's `publicDir`, loaded via a dynamic `import()` of its own absolute URL, never statically imported) and `web/vendor/webmscore/` (type-only declarations, erased at compile time). A static import gets minified/bundled by Rollup and silently breaks the Web-Worker-based wasm loading. See the comments atop `web/src/score-engine.ts` for the full reasoning.
- **`WebMscoreW.version()` is a dead stub** that always returns `-1` in the browser build — don't use it for the upgrade-needed check; compare `metadata.fileVersion` against the hardcoded `ENGINE_FILE_VERSION` constant in `score-engine.ts` instead.
- **`segmentPositions()` crashes** (wasm signature mismatch) in webmscore 1.2.1. `measurePositions()` works fine and is what `Timeline` construction uses — don't reach for `segmentPositions()` as a fallback without re-testing it.
- **`measurePositions().events[]` is already repeats-unrolled** — its `elid` sequence replays repeated sections/D.C. jumps inline, with `events.length` exceeding `elements.length` whenever the piece has repeats. `Timeline` construction (`crates/core/src/timeline.rs`) uses this directly; it does NOT re-derive measure boundaries from MIDI tick positions. MIDI (`saveMidi`) is only parsed for the tempo map.
- **`measurePositions()` times can disagree with the MIDI.** After a D.S./D.C. jumping to a point whose tempo marking sits *before* the jump target, webmscore's MIDI keeps the pre-jump tempo while `measurePositions()` uses the right one (EoSD.mscz drifts 12.4s this way). The timeline therefore takes each measure's time from the MIDI's tempo map, at a tick computed from the score XML's measure lengths + section pauses (`crates/core/src/measure_layout.rs`) — so cursor/seek match what's audible.
- **webmscore's engine is MuseScore 4.0.0** — files saved by MuseScore 4.1+ can use XML it silently ignores. Known case: key signatures (`<concertKey>` instead of `<accidental>`) all vanish. `crates/core/src/engine_compat.rs` rewrites these in memory before loading; extend it if other dropped elements show up. `metadata.fileVersion` (450) doesn't distinguish 4.0 from 4.5 files.
- **cpal's `Stream` is `!Send + !Sync`** on every backend (platform audio handles aren't thread-safe to share). It cannot live in Tauri's managed state directly — see `crates/desktop/src/audio_state.rs` for the pattern (a dedicated parked thread owns the stream for the app's lifetime; only the `Arc<Mutex<Player>>` is shared).
- **Audio output sample rate must match the device's actual rate**, not a hardcoded value — `rustysynth` doesn't resample internally. Query it via `output_cpal::default_output_sample_rate()` before constructing the synth.
- **webmscore's MIDI has one track per staff, all on the same channel** (a piano's two staves are tracks 0 and 1; only track 0 carries the program change and tempo). The Upper/Lower/Both selector mutes a staff by dropping *only note events* from the disabled tracks in `Player` (`set_enabled_tracks`) — never program/controller events, or muting track 0 would lose the instrument. `staff_layout.rs` maps track index -> role from the score XML's `<Part>`/`<Staff>` structure; the mask is ignored unless its length equals the MIDI's track count.
- **Chord symbols are played by webmscore's MIDI, on their own channel.** Each chord symbol becomes a block chord on a per-part "harmony" channel, inside the track of the staff it sits on — the *last* channel of its part, which only exists if the part has a chord symbol. Channel numbers aren't predictable (earlier parts' articulation channels and MIDI ports shift them; a guitar's notes can be on 2 and its chords on 7), so `chord_symbols.rs` reads them off the MIDI: a part's first track initialises each of its channels in order at tick 0. The score XML only says which parts have `<Harmony>`. `Player::set_muted_streams` drops notes of `(track, channel)` streams (independent of the Upper/Lower mask); the text is always drawn by the page renderer. Default is off, except for a lead sheet (chord symbols + at most one melody line, `chords_default_on`). Fixtures in `tests/fixtures/chords_*` are real webmscore exports of small MusicXML scores.
- **Loop regions come from the unrolled timeline**, where one printed measure can appear once per repeat pass. `loopRegionForElidRange` (`web/src/views/practice/timing.ts`) loops a single pass (nearest the head), and the final measure ends at `Timeline.end_ms` (`duration_ms` is the *start* of the last event). `Player::seek`/loop-wrap tolerate event times 2ms before the target and replay program/controller state, since the timeline and `midi_events` compute ms separately.
- **A PDF's tempo lives in its measure points' spacing.** Points are spaced one measure (`beats_per_measure * 60000 / bpm`) apart, and `pdf_calibration::tempo_map` derives the metronome's tempo from that spacing. The BPM/beats are user-set per PDF (`PdfTempo`, stored in `calibration.json` next to the points; default 100 in 4), and `CalibrationOverlay.retime` re-spaces the points whenever they change (and on open, which also fixes points saved by older versions at a fixed 1s = 240 BPM).
- **The package is named `mp-core`, not `core`** — naming it `core` shadows Rust's std `core` crate and breaks rustdoc's doctest harness.

## Commit cadence

Commit after each small milestone/phase is verified — never one giant commit covering multiple phases.
