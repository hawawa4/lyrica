import type { InvokeArgs, InvokeOptions } from '@tauri-apps/api/core'
import type { Positions } from './score-engine'
import type {
  CalibrationPoint,
  ImportTimelineResponse,
  KnowledgeLevel,
  LibraryEntry,
  LibrarySettings,
  Marker,
  MarkerKind,
  MarkerPosition,
  MeasureBox,
  MidiStream,
  OmrProgress,
  PdfTempo,
  PinnedFile,
  Piece,
  RecentFile,
  StaffSystem,
  UpdateInfo,
  UpdateProgress,
} from './types'

/**
 * The frontend's only door to Rust: one thin wrapper per `#[tauri::command]`
 * in `crates/desktop/src/commands.rs`. Everything here is desktop-only for
 * now — the axum shell that would serve the same calls over HTTP isn't built
 * — so calling one outside the Tauri webview throws (a few that have an
 * obvious harmless fallback say so instead).
 */

/** True when running inside the Tauri desktop webview, false in a plain browser tab. */
export function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

/** True on Android (the Tauri mobile build), where some desktop paths — folder dialogs, file access — work differently. */
export function isAndroid(): boolean {
  return isTauri() && /\bAndroid\b/.test(navigator.userAgent)
}

/** Invokes a desktop command. The Tauri API is imported lazily, which keeps it out of a plain-browser bundle's startup. */
async function invoke<T = void>(command: string, args?: InvokeArgs, options?: InvokeOptions): Promise<T> {
  if (!isTauri()) throw new Error(`${command}: desktop-only for now`)
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<T>(command, args, options)
}

/**
 * Invokes a command whose one argument is a file's bytes, sent as the raw
 * request body instead of a JSON array of numbers (several times the size,
 * and slow to build and parse for a PDF of tens of MB). The Rust side reads
 * it with `payload_bytes`.
 */
function invokeBytes<T = void>(command: string, bytes: Uint8Array, options?: InvokeOptions): Promise<T> {
  return invoke<T>(command, bytes, options)
}

// ───────────── Scores ─────────────

/**
 * Rewrites a `.mscz` from a newer MuseScore into what webmscore's 4.0-based
 * engine can read (e.g. 4.1+ key signatures, which it would otherwise drop
 * entirely) — see `crates/core/src/engine_compat.rs`. Returns the input
 * unchanged outside Tauri or when nothing needed adapting.
 */
export async function adaptScoreForEngine(bytes: Uint8Array): Promise<Uint8Array> {
  if (!isTauri()) return bytes
  return new Uint8Array(await invokeBytes<ArrayBuffer>('adapt_score_for_engine', bytes))
}

/** What `relayoutScore` changes besides starting every piece on a new page (see `RelayoutOptions` in `crates/core/src/page_layout.rs`). */
export interface RelayoutOptions {
  /** Re-flow onto a wide page of this width / height, with no manual line/page breaks; `null` keeps the page. */
  wideAspect: number | null
  /** Shown as the title if the score has no title frame (a MusicXML import can lose its own); `null` for none. */
  title: string | null
}

/**
 * Re-lays out an engine re-save before it's loaded again (see
 * `crates/core/src/page_layout.rs`): optionally a wide landscape page whose
 * systems hold many more measures, optionally a title, and always every
 * piece of a multi-piece score on a fresh page. The options travel in a
 * header, the score as the raw body. Returns the input unchanged outside Tauri.
 */
export async function relayoutScore(bytes: Uint8Array, options: RelayoutOptions): Promise<Uint8Array> {
  if (!isTauri()) return bytes
  const header = encodeURIComponent(JSON.stringify({ wide_aspect: options.wideAspect, title: options.title }))
  return new Uint8Array(await invokeBytes<ArrayBuffer>('relayout_score', bytes, { headers: { 'lyrica-relayout-options': header } }))
}

/**
 * Hands webmscore's measurePositions() output + raw saveMidi() bytes to the
 * Rust core, which builds the flattened Timeline (see
 * crates/core/src/timeline.rs — Rust never parses .mscz/MIDI itself, it
 * receives already-exported data from this layer). `scoreBytes`: the `.mscz`
 * webmscore actually loaded (post-upgrade), so the timeline can follow the
 * MIDI's exact timing — see `build_timeline`.
 *
 * Sent as JSON, unlike the single-file commands: it has three arguments, and
 * a MIDI file plus a compressed score are only a few hundred KB.
 */
export function importTimeline(positions: Positions, midiBytes: Uint8Array, scoreBytes: Uint8Array): Promise<ImportTimelineResponse> {
  return invoke('import_timeline', { positions, midiBytes, scoreBytes })
}

/**
 * Detects piece boundaries within a single .mscz file (see
 * crates/core/src/pieces.rs's module docs for why this needs the raw file
 * bytes rather than anything webmscore's JS API exposes). A result with 0 or
 * 1 entries means "not actually multi-piece".
 */
export function detectPieces(bytes: Uint8Array): Promise<Piece[]> {
  return invokeBytes('detect_pieces', bytes)
}

/**
 * The stable identity key (blake3 of the original bytes) every sidecar —
 * markers, ratings, calibration, pins — is stored under, for any file kind.
 * Independent of filename/path (survives a rename/move) and of any upgrade
 * round-trip (callers always pass the *original* bytes).
 *
 * Deliberately not Web Crypto (`crypto.subtle.digest`): it needs a "secure
 * context", which isn't guaranteed for every webview scheme Tauri might load
 * from.
 */
export function hashBytes(bytes: Uint8Array): Promise<string> {
  return invokeBytes('hash_bytes', bytes)
}

// ───────────── Playback ─────────────

export function loadMidi(midiBytes: Uint8Array): Promise<void> {
  return invokeBytes('load_midi', midiBytes)
}

/**
 * Loads a calibration-derived tempo map for metronome-only "playback" of a
 * PDF (no note data — see Rust's `Player::load_tempo_map`). The map is
 * derived on the Rust side (`pdf_tempo_map` needs `numerator` for
 * bar-accent tracking), then loaded.
 */
export async function loadPdfTempoMap(points: CalibrationPoint[], numerator: number, durationMs: number): Promise<void> {
  const tempoMap = await invoke<{ time_ms: number; qpm: number; numerator: number }[]>('pdf_tempo_map', { points, numerator })
  await invoke('load_tempo_map', { tempoMap, durationMs })
}

export function playMidi(playLoop: boolean): Promise<void> {
  return invoke('play', { playLoop })
}

export function stopMidi(): Promise<void> {
  return invoke('stop')
}

/** Freezes playback in place (unlike stopMidi, the loaded midi/position/loop region are untouched) — pair with resumeMidi to continue from exactly where it paused. */
export function pauseMidi(): Promise<void> {
  return invoke('pause')
}

/** Resumes after pauseMidi from exactly where it left off. Errors if nothing was ever loaded/played. */
export function resumeMidi(): Promise<void> {
  return invoke('resume')
}

/** Jumps the playback clock to `targetMs` (within the MIDI file's own 1.0x timeline) — safe whether playing, paused, or stopped-with-something-loaded. */
export function seekMidi(targetMs: number): Promise<void> {
  return invoke('seek', { targetMs })
}

/** Current playback position in seconds, within the MIDI file's own 1.0x timeline. */
export function getPlaybackPosition(): Promise<number> {
  return invoke('playback_position')
}

export function setPlaybackSpeed(speed: number): Promise<void> {
  return invoke('set_speed', { speed })
}

/** `region` is `[loop_start_ms, loop_end_ms]`; `null` clears the loop. */
export function setLoopRegion(region: [number, number] | null): Promise<void> {
  return invoke('set_loop_region', { region })
}

/** `tracks[i]` says whether MIDI track `i` (one per staff) sounds; `null` plays every staff. */
export function setEnabledTracks(tracks: boolean[] | null): Promise<void> {
  return invoke('set_enabled_tracks', { tracks })
}

/** Silences the notes of these `(track, channel)` streams (chord symbols, while chord playback is off); an empty list silences nothing. */
export function setMutedStreams(streams: MidiStream[]): Promise<void> {
  return invoke('set_muted_streams', { streams })
}

export function setMetronomeEnabled(enabled: boolean): Promise<void> {
  return invoke('set_metronome_enabled', { enabled })
}

/** `volume` is 0 (silent) to 1 (full). */
export function setMetronomeVolume(volume: number): Promise<void> {
  return invoke('set_metronome_volume', { volume })
}

// ───────────── Markers ─────────────

export function listMarkers(fileHash: string): Promise<Marker[]> {
  return invoke('list_markers', { fileHash })
}

export function addMarker(fileHash: string, kind: MarkerKind, position: MarkerPosition, text: string): Promise<Marker[]> {
  return invoke('add_marker', { fileHash, kind, position, text })
}

/** Replaces a marker's text and, unless `position` is `null`, moves it. */
export function updateMarker(fileHash: string, markerId: string, text: string, position: MarkerPosition | null): Promise<Marker[]> {
  return invoke('update_marker', { fileHash, markerId, text, position })
}

export function deleteMarker(fileHash: string, markerId: string): Promise<Marker[]> {
  return invoke('delete_marker', { fileHash, markerId })
}

// ───────────── Library: recent, pinned, ratings ─────────────

export function listRecentFiles(): Promise<RecentFile[]> {
  return invoke('list_recent_files')
}

/** Records a file as just-opened; `path` is the real on-disk path (not just a filename). */
export function recordRecentFile(path: string, fileHash: string, title: string): Promise<RecentFile[]> {
  return invoke('record_recent_file', { path, fileHash, title })
}

export function getLibrarySettings(): Promise<LibrarySettings> {
  return invoke('get_library_settings')
}

export function setRootFolder(rootFolder: string | null): Promise<LibrarySettings> {
  return invoke('set_root_folder', { rootFolder })
}

/**
 * Recursive on-demand scan of `root` for every openable file — no indexing,
 * so callers cache the result themselves (see `LibraryView`). Never fails
 * outright: an unreadable subdirectory is skipped on the Rust side.
 */
export function scanLibrary(root: string): Promise<LibraryEntry[]> {
  return invoke('scan_library', { root })
}

export function listPinnedFiles(): Promise<PinnedFile[]> {
  return invoke('list_pinned_files')
}

export function pinFile(path: string, fileHash: string, title: string): Promise<PinnedFile[]> {
  return invoke('pin_file', { path, fileHash, title })
}

export function unpinFile(fileHash: string): Promise<PinnedFile[]> {
  return invoke('unpin_file', { fileHash })
}

/** A piece's "knowledge level" (1-5), keyed by file hash like markers; `null` is unrated. */
export function getKnowledgeLevel(fileHash: string): Promise<KnowledgeLevel | null> {
  return invoke('get_knowledge_level', { fileHash })
}

/** Sets (or with `null` clears) the rating; returns it as stored. */
export function setKnowledgeLevel(fileHash: string, level: KnowledgeLevel | null): Promise<KnowledgeLevel | null> {
  return invoke('set_knowledge_level', { fileHash, level })
}

/** Bulk lookup for the library view's lists — one IPC round-trip rather than one per row. Unrated hashes are absent from the result. */
export function getKnowledgeLevels(fileHashes: string[]): Promise<Record<string, KnowledgeLevel>> {
  return invoke('get_knowledge_levels', { fileHashes })
}

/**
 * Lets the user pick the library folder, returning its path or `null` if
 * they cancelled. On Android this first makes sure Lyrica has "All files
 * access" (the library is scanned and read by path — see
 * `crates/desktop/src/storage.rs`), sending the user to its settings page if
 * not; elsewhere it's the dialog plugin's folder picker. Android's picker
 * opens at `current` (the library folder so far), or Documents.
 */
export async function pickLibraryFolder(current: string | null): Promise<string | null> {
  if (isAndroid()) {
    if (!(await invoke<boolean>('has_all_files_access')) && !(await invoke<boolean>('request_all_files_access'))) {
      throw new Error('Lyrica needs "All files access" to read your scores folder.')
    }
    return invoke<string | null>('pick_folder', { startPath: current })
  }
  const { open } = await import('@tauri-apps/plugin-dialog')
  const selected = await open({ directory: true, multiple: false })
  return !selected || Array.isArray(selected) ? null : selected
}

// ───────────── PDF measures and tempo ─────────────

export function listCalibrationPoints(fileHash: string): Promise<CalibrationPoint[]> {
  return invoke('list_calibration_points', { fileHash })
}

/** Replaces the full point list (there's no incremental id-based CRUD — see pdf_calibration.rs's docs). */
export function saveCalibrationPoints(fileHash: string, points: CalibrationPoint[]): Promise<CalibrationPoint[]> {
  return invoke('save_calibration_points', { fileHash, points })
}

/** The PDF's saved tempo (100 BPM in 4 when never set). */
export function getPdfTempo(fileHash: string): Promise<PdfTempo> {
  return invoke('get_pdf_tempo', { fileHash })
}

/** Saves the PDF's tempo; returns it as stored (clamped to 20-400 BPM, 1-16 beats). */
export function savePdfTempo(fileHash: string, tempo: PdfTempo): Promise<PdfTempo> {
  return invoke('save_pdf_tempo', { fileHash, tempo })
}

/**
 * CV barline detection (see crates/cv-barline) on one rendered page's PNG
 * (from pdf-engine.ts's `canvasToPngBytes`): candidate barline positions per
 * staff system.
 */
export function detectBarlines(pngBytes: Uint8Array): Promise<StaffSystem[]> {
  return invokeBytes('detect_barlines', pngBytes)
}

/** Whether Audiveris (optional OMR measure detection for PDFs) is installed — `false` outside Tauri. */
export async function omrAvailable(): Promise<boolean> {
  if (!isTauri()) return false
  return invoke('omr_available')
}

/**
 * Recognises the measures of the PDF at `path` with Audiveris (seconds per
 * page; runs are queued one at a time on the Rust side). Boxes come back in
 * reading order, as page fractions like `CalibrationPoint`.
 */
export async function recognisePdfMeasures(
  fileHash: string,
  path: string,
  onProgress: (progress: OmrProgress) => void,
): Promise<MeasureBox[]> {
  const { Channel } = await import('@tauri-apps/api/core')
  const channel = new Channel<OmrProgress>()
  channel.onmessage = onProgress
  return invoke('recognise_pdf_measures', { fileHash, path, onProgress: channel })
}

// ───────────── Updates ─────────────

/**
 * Asks GitHub whether a newer release exists. The Rust side does the request
 * (and reports how this copy was installed, which decides whether
 * `installUpdate` can apply it).
 */
export function checkForUpdate(): Promise<UpdateInfo> {
  return invoke('check_for_update')
}

/**
 * Downloads, verifies and installs the latest release (replacing the
 * AppImage in place, or handing a `.deb` to apt behind the system's password
 * prompt). The running app is untouched until `restartApp`.
 */
export async function installUpdate(onProgress: (progress: UpdateProgress) => void): Promise<void> {
  const { Channel } = await import('@tauri-apps/api/core')
  const channel = new Channel<UpdateProgress>()
  channel.onmessage = onProgress
  await invoke('install_update', { onProgress: channel })
}

/** Relaunches into the version `installUpdate` put on disk. */
export function restartApp(): Promise<void> {
  return invoke('restart_app')
}
