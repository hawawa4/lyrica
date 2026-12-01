import { openScore, upgradeScore, scoreFormatOf, getMeasurePositions, getMidi, type OpenScoreResult, type ScoreFormat, type ScoreMetadata, type WebMscore, type Positions } from '../score-engine'
import { loadPdf, renderPdfPage, canvasToPngBytes, type PdfDocument } from '../pdf-engine'
import { PageView, ZOOM_STEP, MIN_ZOOM, MAX_ZOOM, PAGE_RENDERED_EVENT } from '../render/PageView'
import { SelectionOverlay, type MeasureRange } from '../render/SelectionOverlay'
import { BookPageView } from '../render/BookPageView'
import { ScrollPageView } from '../render/ScrollPageView'
import { NearViewportObserver, CurrentPageTracker, preserveScrollRatio } from '../render/scroll-utils'
import { CalibrationOverlay, type PointRange } from './CalibrationOverlay'
import { Cursor } from '../render/Cursor'
import { PlaybackHeadMarker } from '../render/PlaybackHeadMarker'
import {
  isTauri,
  importTimeline,
  loadMidi,
  playMidi,
  stopMidi,
  pauseMidi,
  resumeMidi,
  seekMidi,
  setPlaybackSpeed,
  setLoopRegion,
  setEnabledTracks,
  setMutedStreams,
  setMetronomeEnabled,
  setMetronomeVolume,
  contentHash,
  recordRecentFile,
  hashBytes,
  getPdfTempo,
  listCalibrationPoints,
  saveCalibrationPoints,
  savePdfTempo,
  loadPdfTempoMap,
  detectBarlines,
  omrAvailable,
  recognisePdfMeasures,
  getKnowledgeLevel,
  listPinnedFiles,
  pinFile,
  unpinFile,
  setKnowledgeLevel,
  detectPieces,
  getPlaybackPosition,
  adaptScoreForEngine,
  widenScorePages,
} from '../api-client'
import { MarkerOverlay, type MarkerHost, type MarkerTool } from './MarkerOverlay'
import { PiecesIndex } from './PiecesIndex'
import { RatingStars } from './RatingStars'
import { TabBar, type TabInfo } from './TabBar'
import type { CalibrationPoint, KnowledgeLevel, MidiStream, Piece, StaffRole, StaffSystem, Timeline, TimelineEvent } from '../types'
import { loopRegionForElidRange } from '../loop-region'
import { saveSession, loadWideLayoutPref, saveWideLayoutPref, type Session } from '../session'
import { initTheme, applyTheme, THEME_LABELS, THEME_ICONS, type Theme } from '../theme'
import { icon } from '../icons'

/**
 * Everything that used to be a single set of global variables/objects,
 * bundled per open file (keyed by file hash) so switching tabs swaps state
 * wholesale instead of mutating shared globals. `pageView`/`selectionOverlay`
 * each own DOM-cached state (rendered SVG pages, measure selection boxes)
 * tied to a specific container element — one dedicated, hidden/shown
 * `pageContainerEl` per tab, rather than one shared instance repointed at a
 * new score, so switching back to an already-open tab never re-fetches
 * already-rendered pages (the "no re-fetch lag" requirement).
 *
 * Two kinds: `.mscz` tabs (real note data, full timeline/pieces) and
 * PDF tabs (no note data, just rendered pages + user-calibrated
 * tempo points for metronome-only playback). A discriminated union rather
 * than one shape with optional fields, since the two kinds share almost
 * nothing beyond "a tab with a title and a page area."
 */
/** stopped: head at rest, no audio engine activity. playing: Cursor is polling. paused: frozen mid-playback, resumable from exactly this position. */
type TransportState = 'stopped' | 'playing' | 'paused'

/** Toggle-button "on" state: the tonal highlight plus the matching ARIA state. */
function setPressed(el: HTMLElement, on: boolean): void {
  el.classList.toggle('active', on)
  el.setAttribute('aria-pressed', String(on))
}

/** Which staves of a `.mscz` sound: both, or just the upper/lower one of each multi-staff part (a piano's right/left hand). */
type StaffMode = 'both' | 'upper' | 'lower'

const STAFF_MODES: { mode: StaffMode; label: string; title: string }[] = [
  { mode: 'both', label: 'Both', title: 'Play both staves' },
  { mode: 'upper', label: 'Upper', title: 'Play only the upper staff (right hand) — the lower one is silent' },
  { mode: 'lower', label: 'Lower', title: 'Play only the lower staff (left hand) — the upper one is silent' },
]

/** The `set_enabled_tracks` mask for `mode`: `null` (everything) unless a staff is being muted. Single-staff parts always sound. */
function enabledTracksFor(roles: StaffRole[], mode: StaffMode): boolean[] | null {
  if (mode === 'both' || roles.length === 0) return null
  return roles.map((role) => role === 'solo' || role === mode)
}

/** "Page display" mode: a single rendered page (today's default), or a two-page "book" spread (`BookPageView`). Both expose this exact shape — see `BookPageView`'s module docs for why that's the chosen integration point rather than threading a mode flag through every call site. */
interface PageDisplay {
  setScore(score: WebMscore, pageCount: number): Promise<void>
  showPage(index: number): Promise<void>
  next(): Promise<void>
  prev(): Promise<void>
  readonly page: number
  readonly pages: number
  getZoom(): number
  setZoom(zoom: number): void
  setZoomToWidth(availableWidthPx: number): void
  setZoomToHeight(availableHeightPx: number): void
  getPositions(): Positions | null
  /** The concrete page-stage element currently showing `page`, or `null` — needed because book mode has two independent stages, only one of which holds any given page at a time. See `PageView.stageFor`'s docs. */
  stageFor(page: number): HTMLElement | null
}

/** Shared shape of `SelectionOverlay` and `BookPageView`'s own onSelect/onSeek facade (see that file's docs). */
interface SelectionSource {
  onSelect(callback: (range: MeasureRange | null) => void): void
  onSeek(callback: (elid: number, extend: boolean) => void): void
  /** Highlights `range` without firing `onSelect` — `null` clears the highlight. */
  setSelection(range: MeasureRange | null): void
  destroy(): void
  /**
   * Re-pushes the given page's measure-box positions into whichever
   * overlay(s) actually need them. For a plain `SelectionOverlay` this is
   * exactly `setPage`; `BookPageView` ignores the arguments and instead
   * re-derives each side's own correct page from its own `left`/`right`
   * state, since its two sides are never on the same page as each other.
   * Exists because `activateTab` needs to force this sync on every
   * (re)activation (see its own comment for why `PageView`'s onPageChange
   * callback alone isn't reliable there) without needing to branch on
   * which display mode is active.
   */
  resync(allElements: Positions['elements'], page: number): void
}

/** What `loadEngineScore` produces. */
interface LoadedScore {
  score: WebMscore
  metadata: ScoreMetadata
  /** The title as the file itself reported it (empty when it has none). */
  title: string
  /** Exactly the `.mscz` webmscore holds — the timeline's measure layout is read from it. */
  loadedBytes: Uint8Array
}

interface MsczTabState {
  kind: 'mscz'
  fileHash: string
  /** Where the file was read from, for restoring the session — `null` when opened without a path (drag-drop in a browser). */
  path: string | null
  title: string
  score: WebMscore
  pageView: PageDisplay
  selectionOverlay: SelectionSource
  pageContainer: HTMLDivElement
  timeline: Timeline | null
  /** Cached `saveMidi()` output — re-exporting it on every tab activation costs seconds on a long multi-piece score. */
  midiBytes: Uint8Array | null
  /** Piece boundaries for a multi-piece file (see `PiecesIndex`), detected once at open. Empty/single-entry for an ordinary single-piece file. */
  pieces: Piece[]
  selection: MeasureRange | null
  /** The measure shift+click extends a selection from: the last one clicked, or where the last drag started. */
  anchorElid: number | null
  /** Staff of each MIDI track, from the score — empty when unknown, which leaves the staff selector unavailable. */
  staffRoles: StaffRole[]
  /** Which staves sound — per tab, like speed. */
  staffMode: StaffMode
  /** Where the score's chord symbols sound in the MIDI — empty when it has none, which leaves the chord toggle unavailable. */
  chordStreams: MidiStream[]
  /** Whether chord symbols are played — per tab. The text is always drawn; this only gates the sound. */
  playChords: boolean
  speed: number
  loopRegion: [number, number] | null
  originalBytes: Uint8Array
  /** What `originalBytes` is, to re-import it (the wide layout toggle reloads the score from scratch). */
  format: ScoreFormat
  /** Whether the score is laid out on a wide landscape page (many measures per line) instead of its own page — see `page_layout.rs`. Markers are page-position based, so each layout keeps its own set. */
  wideLayout: boolean
  transportState: TransportState
  /** Where the playback-head marker currently sits, in the timeline's 1.0x-speed milliseconds — independent of whether audio is actually running. */
  headMs: number
  /** Whether this tab is currently showing a single page or a two-page "book" spread — toggled by the book-mode button, persisted per tab (not globally) since different open scores may suit different modes. */
  bookMode: boolean
  /** Scroll mode (all pages in one continuous strip) — vertical, or horizontal when `bookMode` is also on. */
  scrollMode: boolean
}

/** One rendered PDF page's own container + measure overlay — `PdfTabState`'s `canvasContainer`/`calibrationOverlay`/`currentPage` fields are exactly this shape; book mode adds a second one (`rightPane`) rather than duplicating these three fields inline. */
interface PdfPane {
  canvasContainer: HTMLDivElement
  calibrationOverlay: CalibrationOverlay
  currentPage: number
}

interface PdfTabState {
  kind: 'pdf'
  fileHash: string
  path: string | null
  title: string
  doc: PdfDocument
  pageCount: number
  currentPage: number
  zoom: number
  pageContainer: HTMLDivElement
  canvasContainer: HTMLDivElement
  calibrationOverlay: CalibrationOverlay
  /** Book mode's second page-stage, alongside this tab's own primary `canvasContainer`/`calibrationOverlay`/`currentPage` (which always plays the "left" role) — `null` outside book mode. Both panes' `CalibrationOverlay`s are independently interactive (drag-select, double-click-seek) and are kept showing the same underlying `points` array; only the primary one owns persistence (`onChange` -> `saveCalibrationPoints`), since both views are always in sync on the same data, not independent copies. */
  extraPanes: PdfPane[]
  /** The page the primary pane shows — equals `currentPage` except in scroll mode, where `currentPage` is whichever page is most in view while the primary pane stays on page 0. */
  primaryPage: number
  /** Whether this tab is currently showing a single page or a two-page "book" spread — mirrors `MsczTabState.bookMode`. */
  bookMode: boolean
  /** Scroll mode: `extraPanes` holds every page after the first, rendered lazily as they near the viewport. */
  scrollMode: boolean
  /** width/height of each page, filled in when scroll mode is first entered (placeholders need it before a page renders). */
  aspects: number[] | null
  /** Scroll mode's zoom each page was last rendered at — a page is re-rendered when this differs from the current zoom. */
  scrollRendered: Map<number, number>
  scrollNear: NearViewportObserver | null
  scrollTracker: CurrentPageTracker | null
  points: CalibrationPoint[]
  selectedRange: PointRange | null
  /** The measure shift+click extends a selection from — see `MsczTabState.anchorElid`. */
  anchorIndex: number | null
  /** Beats per measure, set by the user (see `PdfTempo`). */
  numerator: number
  /** The tempo the user practises this PDF at; measure points are spaced `numerator * 60000 / bpm` ms apart. */
  bpm: number
  speed: number
  loopRegion: [number, number] | null
  transportState: TransportState
  headMs: number
}

type TabState = MsczTabState | PdfTabState

/** Until a PDF's saved tempo loads (or with no desktop backend): 100 BPM in 4 — a PDF has no tempo or time signature the app can read, so the user sets both. */
const PDF_DEFAULT_NUMERATOR = 4
const PDF_DEFAULT_BPM = 100

/** One measure's length (ms) at the tab's tempo. */
function pdfMeasureMs(tab: { bpm: number; numerator: number }): number {
  return (tab.numerator * 60_000) / tab.bpm
}

/**
 * Maps a time on the old point spacing to the same spot on the new one, by
 * interpolating between the points (index i sits at `old[i]` / `fresh[i]`)
 * — so the head and a loop stay on the same measures across a tempo change.
 */
function remapPointTime(ms: number, old: CalibrationPoint[], fresh: CalibrationPoint[]): number {
  const n = Math.min(old.length, fresh.length)
  if (n < 2) return ms
  let i = 0
  while (i < n - 2 && old[i + 1].time_ms <= ms) i++
  const span = old[i + 1].time_ms - old[i].time_ms || 1
  const t = (ms - old[i].time_ms) / span
  return fresh[i].time_ms + t * (fresh[i + 1].time_ms - fresh[i].time_ms)
}
const PDF_BASE_WIDTH = 700
const PDF_ZOOM_STEP = 0.25
const PDF_MIN_ZOOM = 0.5
const PDF_MAX_ZOOM = 3

/**
 * The practice screen: toolbar/sidebar/tab-bar/page-area for opened files.
 * Reached from the library view by opening a file — `openBytes` is the
 * single entry point both the library view and this view's own open/drop/
 * recent-file handlers funnel through.
 */
export class PracticeView {
  readonly root: HTMLDivElement

  private readonly fileInput: HTMLInputElement
  /** Errors/warnings only (a chip that hides itself when empty) — the open file's name lives in `titleEl`. */
  private readonly statusEl: HTMLSpanElement
  private readonly titleEl: HTMLSpanElement
  private readonly controlbarEl: HTMLDivElement
  private readonly zenBtn: HTMLButtonElement
  private readonly zenExitBtn: HTMLButtonElement
  private readonly openFileBtn: HTMLButtonElement
  private readonly emptyLibraryBtn: HTMLButtonElement
  private readonly emptyOpenBtn: HTMLButtonElement
  private readonly navEl: HTMLDivElement
  private readonly transportEl: HTMLDivElement
  private readonly zoomGroupEl: HTMLDivElement
  private readonly pageIndicatorEl: HTMLSpanElement
  private readonly prevBtn: HTMLButtonElement
  private readonly nextBtn: HTMLButtonElement
  private readonly gotoMeasureInput: HTMLInputElement
  private readonly gotoMeasureBtn: HTMLButtonElement
  private readonly playBtn: HTMLButtonElement
  private readonly stopBtn: HTMLButtonElement
  private readonly speedButtons: Record<number, HTMLButtonElement>
  private readonly staffGroupEl: HTMLDivElement
  private readonly chordGroupEl: HTMLDivElement
  private readonly chordBtn: HTMLButtonElement
  private readonly staffButtons: Record<StaffMode, HTMLButtonElement>
  private readonly metronomeBtn: HTMLButtonElement
  private readonly metronomeVolumeInput: HTMLInputElement
  private readonly pdfTempoGroupEl: HTMLDivElement
  private readonly pdfBpmInput: HTMLInputElement
  private readonly pdfBeatsInput: HTMLInputElement
  /** Whether the click track is on — a global setting (the audio engine has one player), kept across tab switches. */
  private metronomeOn = false
  private readonly pageContainerEl: HTMLDivElement
  private readonly emptyStateEl: HTMLDivElement
  private readonly selectionStatusEl: HTMLSpanElement
  private readonly loopStatusEl: HTMLSpanElement
  private readonly calibrationStatusEl: HTMLSpanElement
  private readonly ratingMountEl: HTMLSpanElement
  private readonly ratingStars: RatingStars
  /** Pin toggle beside the stars — only offered for a tab with a path on disk and a stable hash, same as the library's pin. */
  private readonly pinBtn: HTMLButtonElement
  private readonly pdfControlsEl: HTMLDivElement
  private readonly rescanMeasuresBtn: HTMLButtonElement
  private readonly zoomOutBtn: HTMLButtonElement
  private readonly zoomInBtn: HTMLButtonElement
  private readonly zoomIndicatorEl: HTMLInputElement
  private readonly fitWidthBtn: HTMLButtonElement
  private readonly fitHeightBtn: HTMLButtonElement
  private readonly zoomResetBtn: HTMLButtonElement
  private readonly bookModeBtn: HTMLButtonElement
  private readonly scrollModeBtn: HTMLButtonElement
  private readonly wideLayoutBtn: HTMLButtonElement
  private readonly markerToolsEl: HTMLDivElement
  private readonly textToolBtn: HTMLButtonElement
  private readonly fingeringToolBtn: HTMLButtonElement
  private readonly themeSwitchEl: HTMLDivElement
  private readonly dropOverlay: HTMLDivElement
  private readonly libraryBtn: HTMLButtonElement
  private readonly loadingOverlayEl: HTMLDivElement
  private readonly loadingTitleEl: HTMLDivElement
  private readonly loadingStepEl: HTMLDivElement
  /** How many opens are in flight — the loading overlay stays up until the last one finishes. */
  private loadingCount = 0

  private readonly tabs = new Map<string, TabState>()
  /** True while a tab is being re-laid out, so a second toggle can't interleave with it. */
  private layoutChanging = false
  /** True while `restoreSession` is still reopening files — see `persistSession`. */
  private restoringSession = false
  private activeHash: string | null = null

  private readonly tabBar: TabBar
  private readonly msczCursor: Cursor<TimelineEvent>
  private readonly pdfCursor: Cursor<CalibrationPoint>
  private readonly markerOverlay: MarkerOverlay
  private readonly piecesIndex: PiecesIndex
  private readonly cursorBoxEl: HTMLDivElement
  private readonly headMarker: PlaybackHeadMarker

  /** Called every time a file finishes opening and is recorded as a recent file — lets the library view refresh its recent-files list without this view needing to know it exists. */
  private onFileOpenedCallback: (() => void) | null = null

  constructor(container: HTMLElement) {
    initTheme()

    this.root = document.createElement('div')
    this.root.id = 'app'
    this.root.innerHTML = `
      <header class="toolbar">
        <div class="appbar">
          <button id="back-to-library-btn" class="tool-btn" hidden title="Back to library">${icon('arrow_back', 18)}<span>Library</span></button>
          <button id="open-file-btn" class="tool-btn" hidden title="Open a .mscz, MusicXML or .pdf file">${icon('folder_open', 18)}<span>Open file</span></button>
          <input id="file-input" type="file" accept=".mscz,.mscx,.musicxml,.mxl,.xml,.pdf" hidden />
          <div class="appbar-title">
            <span id="piece-title" class="piece-title"></span>
            <span id="rating-mount" class="rating-mount" style="display:none;"></span>
          </div>
          <div class="appbar-status">
            <span id="selection-status" class="chip"></span>
            <span id="loop-status" class="chip chip-loop"></span>
            <span id="calibration-status" class="chip chip-info"></span>
            <span id="status" class="chip chip-notice" role="status" title="Click to dismiss"></span>
          </div>
          <div class="appbar-actions">
            <button id="zen-btn" class="icon-btn" title="Zen mode: hide everything but the sheet (F)" aria-label="Zen mode">${icon('fullscreen')}</button>
            <div id="theme-switch" class="tool-group theme-switch" role="radiogroup" aria-label="Theme"></div>
          </div>
        </div>

        <div id="controlbar" class="controlbar" hidden>
          <div id="transport" class="transport" style="display:none;">
            <button id="play-btn" class="play-btn primary" disabled title="Play (Space)" aria-label="Play">${icon('play', 26)}</button>
            <div class="tool-group">
              <button id="stop-btn" class="icon-btn" disabled title="Stop (Esc)" aria-label="Stop">${icon('stop')}</button>
              <span class="tool-sep"></span>
              <button id="speed-05" class="seg-btn" disabled title="Half speed">0.5&times;</button>
              <button id="speed-075" class="seg-btn" disabled title="Three-quarter speed">0.75&times;</button>
              <button id="speed-10" class="seg-btn" disabled title="Full speed">1&times;</button>
            </div>
            <div id="staff-group" class="tool-group" role="group" aria-label="Staves to play" style="display:none;">
              <span class="tool-caption">Staff</span>
            </div>
            <div id="chord-group" class="tool-group" role="group" aria-label="Chord symbols" style="display:none;">
              <button id="chord-btn" class="icon-btn" type="button" aria-pressed="false" aria-label="Play chord symbols">${icon('chords')}</button>
            </div>
            <div class="tool-group">
              <button id="metronome-btn" class="icon-btn metronome-btn" disabled aria-pressed="false" title="Metronome (M)" aria-label="Metronome">${icon('metronome')}</button>
              <input id="metronome-volume" type="range" min="0" max="100" step="1" class="metronome-volume" title="Metronome volume" aria-label="Metronome volume" />
            </div>
            <div id="pdf-tempo-group" class="tool-group" role="group" aria-label="Tempo" style="display:none;">
              <span class="tool-caption">BPM</span>
              <input id="pdf-bpm" class="tempo-input" type="number" inputmode="numeric" min="20" max="400" step="1" aria-label="Tempo in beats per minute" />
              <span class="tool-sep"></span>
              <span class="tool-caption">Beats</span>
              <input id="pdf-beats" class="tempo-input" type="number" inputmode="numeric" min="1" max="16" step="1" aria-label="Beats per measure" />
            </div>
          </div>

          <div id="nav" class="tool-group" style="display:none;">
            <button id="prev-page" class="icon-btn" title="Previous page (&larr;)" aria-label="Previous page">${icon('chevron_left')}</button>
            <span id="page-indicator" class="page-indicator"></span>
            <button id="next-page" class="icon-btn" title="Next page (&rarr;)" aria-label="Next page">${icon('chevron_right')}</button>
            <span class="tool-sep"></span>
            <label class="goto-field" title="Jump to a measure number">
              <input id="goto-measure-input" type="number" min="1" placeholder="Measure" class="goto-measure-input" aria-label="Go to measure" />
              <button id="goto-measure-btn" class="icon-btn" title="Go to measure (Enter)" aria-label="Go to measure">${icon('arrow_forward', 18)}</button>
            </label>
          </div>

          <div class="controlbar-spacer"></div>

          <div id="zoom-group" class="tool-group zoom-control" style="display:none;">
            <button id="zoom-out" class="icon-btn" title="Zoom out (Ctrl + scroll)" aria-label="Zoom out">${icon('remove')}</button>
            <input id="zoom-indicator" class="zoom-indicator" type="text" inputmode="numeric" value="100%" title="Zoom level: click and type a percentage, then press Enter" aria-label="Zoom percentage" />
            <button id="zoom-in" class="icon-btn" title="Zoom in (Ctrl + scroll)" aria-label="Zoom in">${icon('add')}</button>
            <span class="tool-sep"></span>
            <button id="fit-width-btn" class="icon-btn" title="Fit to width" aria-label="Fit to width">${icon('fit_width')}</button>
            <button id="fit-height-btn" class="icon-btn" title="Fit to height" aria-label="Fit to height">${icon('fit_height')}</button>
            <button id="zoom-reset-btn" class="icon-btn zoom-reset" title="Reset zoom to 100%" aria-label="Reset zoom">1:1</button>
            <span class="tool-sep"></span>
            <button id="book-mode-btn" class="icon-btn" title="Book mode: show two pages side by side" aria-label="Book mode">${icon('book')}</button>
            <button id="scroll-mode-btn" class="icon-btn" title="Scroll mode: all pages in one continuous strip (with Book mode: scrolls sideways)" aria-label="Scroll mode">${icon('scroll')}</button>
            <button id="wide-layout-btn" class="icon-btn" title="Wide layout: re-flow the score onto a wide page so each line holds more measures" aria-label="Wide layout">${icon('wide_page')}</button>
          </div>

          <div id="marker-tools" class="tool-group" role="group" aria-label="Markers" style="display:none;">
            <button id="text-tool-btn" class="icon-btn marker-tool-btn" title="Text marker: click a measure to write a note above it (T)" aria-label="Text marker">${icon('text', 20)}</button>
            <button id="fingering-tool-btn" class="icon-btn marker-tool-btn" title="Fingering: click where the numbers go, then type digits 1-5 (G)" aria-label="Fingering marker">${icon('fingering', 22)}</button>
          </div>
        </div>
      </header>

      <div class="sidebar">
        <div id="pieces-index" class="sidebar-section"></div>
      </div>

      <div class="main-area">
        <div class="page-area-wrap">
          <div id="pdf-controls" class="pdf-overlay-controls" style="display:none;">
            <button id="toggle-measure-markers-btn" class="icon-btn" aria-pressed="true" title="Show/hide measure markers"></button>
            <button id="rescan-measures-btn" class="icon-btn" title="Rescan measures (clears and re-detects all measure markers)" aria-label="Rescan measures">${icon('refresh', 18)}</button>
          </div>
          <div id="page" class="page-area">
            <div class="empty-state" id="empty-state">
              <img class="empty-state-logo" src="/lyrica-hat.png" alt="" width="64" height="64" />
              <div class="empty-state-title">No sheet open</div>
              <div class="hint">Drag a .mscz, MusicXML or .pdf file onto this window, or pick one from your library.</div>
              <div class="empty-state-actions">
                <button id="empty-library-btn" class="primary" hidden>${icon('folder_open', 18)}<span>Browse library</span></button>
                <button id="empty-open-btn" class="primary" hidden>${icon('folder_open', 18)}<span>Open file</span></button>
              </div>
            </div>
          </div>
          <div id="loading-overlay" class="loading-overlay" style="display:none;" role="status" aria-live="polite">
            <div class="loading-card">
              <div class="spinner"></div>
              <div class="loading-title"></div>
              <div class="loading-step"></div>
            </div>
          </div>
        </div>
      </div>

      <div id="tab-bar" class="tab-bar"></div>
      <button id="zen-exit-btn" class="zen-exit" title="Exit zen mode (F)">${icon('close', 16)}<span>Exit zen mode</span></button>
      <div id="drop-overlay" class="drop-overlay" style="display:none;">Drop to open</div>
    `
    this.root.classList.add('no-sidebar') // until a multi-piece score is opened
    container.appendChild(this.root)

    this.fileInput = this.root.querySelector('#file-input')!
    this.statusEl = this.root.querySelector('#status')!
    this.statusEl.addEventListener('click', () => {
      this.statusEl.textContent = ''
    })
    this.titleEl = this.root.querySelector('#piece-title')!
    this.controlbarEl = this.root.querySelector('#controlbar')!
    this.zenBtn = this.root.querySelector('#zen-btn')!
    this.zenExitBtn = this.root.querySelector('#zen-exit-btn')!
    this.openFileBtn = this.root.querySelector('#open-file-btn')!
    this.emptyLibraryBtn = this.root.querySelector('#empty-library-btn')!
    this.emptyOpenBtn = this.root.querySelector('#empty-open-btn')!
    this.navEl = this.root.querySelector('#nav')!
    this.transportEl = this.root.querySelector('#transport')!
    this.zoomGroupEl = this.root.querySelector('#zoom-group')!
    this.pageIndicatorEl = this.root.querySelector('#page-indicator')!
    this.prevBtn = this.root.querySelector('#prev-page')!
    this.nextBtn = this.root.querySelector('#next-page')!
    this.gotoMeasureInput = this.root.querySelector('#goto-measure-input')!
    this.gotoMeasureBtn = this.root.querySelector('#goto-measure-btn')!
    this.playBtn = this.root.querySelector('#play-btn')!
    this.stopBtn = this.root.querySelector('#stop-btn')!
    this.speedButtons = {
      0.5: this.root.querySelector('#speed-05')!,
      0.75: this.root.querySelector('#speed-075')!,
      1.0: this.root.querySelector('#speed-10')!,
    }
    this.staffGroupEl = this.root.querySelector('#staff-group')!
    this.staffButtons = {} as Record<StaffMode, HTMLButtonElement>
    for (const { mode, label, title } of STAFF_MODES) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'seg-btn'
      btn.textContent = label
      btn.title = title
      btn.addEventListener('click', () => void this.setStaffMode(mode))
      this.staffButtons[mode] = btn
      this.staffGroupEl.appendChild(btn)
    }
    this.chordGroupEl = this.root.querySelector('#chord-group')!
    this.chordBtn = this.root.querySelector('#chord-btn')!
    this.chordBtn.addEventListener('click', () => void this.toggleChords())
    this.metronomeBtn = this.root.querySelector('#metronome-btn')!
    this.metronomeVolumeInput = this.root.querySelector('#metronome-volume')!
    this.pdfTempoGroupEl = this.root.querySelector('#pdf-tempo-group')!
    this.pdfBpmInput = this.root.querySelector('#pdf-bpm')!
    this.pdfBeatsInput = this.root.querySelector('#pdf-beats')!
    this.pageContainerEl = this.root.querySelector('#page')!
    this.emptyStateEl = this.root.querySelector('#empty-state')!
    this.selectionStatusEl = this.root.querySelector('#selection-status')!
    this.loopStatusEl = this.root.querySelector('#loop-status')!
    this.calibrationStatusEl = this.root.querySelector('#calibration-status')!
    this.ratingMountEl = this.root.querySelector('#rating-mount')!
    this.ratingStars = new RatingStars()
    this.ratingMountEl.appendChild(this.ratingStars.el)
    this.pinBtn = document.createElement('button')
    this.pinBtn.type = 'button'
    this.pinBtn.className = 'icon-btn pin-btn'
    this.pinBtn.hidden = true
    this.pinBtn.addEventListener('click', () => void this.togglePinForActiveTab())
    this.ratingMountEl.appendChild(this.pinBtn)
    this.ratingStars.onChange((level) => void this.handleRatingChange(level))
    this.pdfControlsEl = this.root.querySelector('#pdf-controls')!
    this.rescanMeasuresBtn = this.root.querySelector('#rescan-measures-btn')!
    this.zoomOutBtn = this.root.querySelector('#zoom-out')!
    this.zoomInBtn = this.root.querySelector('#zoom-in')!
    this.zoomIndicatorEl = this.root.querySelector('#zoom-indicator')!
    this.fitWidthBtn = this.root.querySelector('#fit-width-btn')!
    this.fitHeightBtn = this.root.querySelector('#fit-height-btn')!
    this.zoomResetBtn = this.root.querySelector('#zoom-reset-btn')!
    this.bookModeBtn = this.root.querySelector('#book-mode-btn')!
    this.scrollModeBtn = this.root.querySelector('#scroll-mode-btn')!
    this.wideLayoutBtn = this.root.querySelector('#wide-layout-btn')!
    this.markerToolsEl = this.root.querySelector('#marker-tools')!
    this.textToolBtn = this.root.querySelector('#text-tool-btn')!
    this.fingeringToolBtn = this.root.querySelector('#fingering-tool-btn')!
    this.themeSwitchEl = this.root.querySelector('#theme-switch')!
    this.dropOverlay = this.root.querySelector('#drop-overlay')!
    this.libraryBtn = this.root.querySelector('#back-to-library-btn')!
    this.loadingOverlayEl = this.root.querySelector('#loading-overlay')!
    this.loadingTitleEl = this.root.querySelector('.loading-title')!
    this.loadingStepEl = this.root.querySelector('.loading-step')!

    // Three icon buttons, exactly one pressed (radio semantics).
    const themeButtons = new Map<Theme, HTMLButtonElement>()
    const syncThemeButtons = (): void => {
      const current = document.documentElement.getAttribute('data-theme') ?? 'light'
      for (const [theme, btn] of themeButtons) {
        btn.classList.toggle('active', theme === current)
        btn.setAttribute('aria-checked', String(theme === current))
      }
    }
    for (const theme of Object.keys(THEME_LABELS) as Theme[]) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'icon-btn theme-btn'
      btn.setAttribute('role', 'radio')
      btn.title = `${THEME_LABELS[theme]} theme`
      btn.innerHTML = THEME_ICONS[theme]
      btn.addEventListener('click', () => {
        applyTheme(theme)
        syncThemeButtons()
      })
      themeButtons.set(theme, btn)
      this.themeSwitchEl.appendChild(btn)
    }
    syncThemeButtons()

    const goToLibrary = (): void => {
      location.hash = '#/library'
    }
    this.libraryBtn.addEventListener('click', goToLibrary)
    this.emptyLibraryBtn.addEventListener('click', goToLibrary)
    this.zenBtn.addEventListener('click', () => this.toggleZenMode())
    this.zenExitBtn.addEventListener('click', () => this.toggleZenMode())

    const tabBarEl = this.root.querySelector<HTMLDivElement>('#tab-bar')!
    this.tabBar = new TabBar(tabBarEl)
    this.tabBar.onSwitch((hash) => void this.switchToTab(hash))
    this.tabBar.onClose((hash) => this.closeTab(hash))
    this.tabBar.onAdd(() => {
      location.hash = '#/library'
    })

    this.msczCursor = new Cursor<TimelineEvent>((event) => {
      const active = this.activeTab()
      if (!active || active.kind !== 'mscz') return
      if (!active.pageView.stageFor(event.page)) {
        void active.pageView.showPage(event.page)
      }
      this.mountOverlaysOnPage(active, event.page)
      const { width, height } = this.pageSize(active, event.page)
      this.cursorBoxEl.style.display = 'block'
      this.cursorBoxEl.style.left = `${(event.bbox.x / width) * 100}%`
      this.cursorBoxEl.style.top = `${(event.bbox.y / height) * 100}%`
      this.cursorBoxEl.style.width = `${(event.bbox.sx / width) * 100}%`
      this.cursorBoxEl.style.height = `${(event.bbox.sy / height) * 100}%`
      this.headMarker.setPosition((event.bbox.x / width) * 100, (event.bbox.y / height) * 100)
      this.revealIfOffscreen(active, this.cursorBoxEl)
      active.headMs = event.time_ms
    })

    /**
     * PDF mode has no bbox to draw a highlight box from — only each
     * calibration point's own `{page, x, y}` — so this highlights the
     * *segment* currently playing (from the active point to the next one,
     * or a small fixed window past the last point) by driving
     * CalibrationOverlay's own selection highlighting, the same highlight
     * style drag-selecting a loop range already uses.
     */
    this.pdfCursor = new Cursor<CalibrationPoint>((_point, itemIndex) => {
      const active = this.activeTab()
      if (!active || active.kind !== 'pdf') return
      const points = active.calibrationOverlay.getPoints()
      const target = points[itemIndex]
      if (!target) return
      if (!this.pdfPaneFor(active, target.page)) {
        void this.showPdfPage(active, target.page)
      }
      this.setPdfPlayingIndex(active, target.page, itemIndex)
      const pane = this.pdfPaneFor(active, target.page)
      if (pane) pane.canvasContainer.appendChild(this.headMarker.el)
      // target.x/y are already a 0-1 fraction of the page (see
      // CalibrationOverlay's module docs) — no canvas-size division needed.
      this.headMarker.setPosition(target.x * 100, target.y * 100)
      this.revealIfOffscreen(active, this.headMarker.el)
      active.headMs = target.time_ms
    })

    this.markerOverlay = new MarkerOverlay()
    this.markerOverlay.onToolChange((tool) => this.renderMarkerToolButtons(tool))
    this.markerOverlay.onError((message) => {
      this.statusEl.textContent = message
    })
    this.textToolBtn.addEventListener('click', () => this.toggleMarkerTool('text'))
    this.fingeringToolBtn.addEventListener('click', () => this.toggleMarkerTool('fingering'))
    // Any stage of the active tab switching page (navigation, book-mode
    // spread, zoom re-render of a PDF) needs that page's markers drawn.
    this.pageContainerEl.addEventListener(PAGE_RENDERED_EVENT, () => this.markerOverlay.refresh())

    const piecesIndexEl = this.root.querySelector<HTMLDivElement>('#pieces-index')!
    this.piecesIndex = new PiecesIndex(piecesIndexEl)
    this.piecesIndex.onJumpToElid((elid) => this.jumpToElid(elid))

    this.cursorBoxEl = document.createElement('div')
    this.cursorBoxEl.style.position = 'absolute'
    this.cursorBoxEl.style.border = '2px solid var(--cursor-box)'
    this.cursorBoxEl.style.background = 'var(--cursor-fill)'
    this.cursorBoxEl.style.pointerEvents = 'none'
    this.cursorBoxEl.style.display = 'none'

    /**
     * Always-visible playback-head indicator (unlike cursorBoxEl, which only
     * shows while actively playing) — one shared instance, re-mounted onto
     * whichever tab's page-stage is active, same lifecycle as cursorBoxEl.
     */
    this.headMarker = new PlaybackHeadMarker()

    for (const [value, btn] of Object.entries(this.speedButtons)) {
      btn.addEventListener('click', () => this.setSpeed(Number(value)))
    }
    setPressed(this.speedButtons[1.0], true)

    this.metronomeBtn.addEventListener('click', () => this.setMetronomeOn(!this.metronomeOn))
    this.metronomeVolumeInput.value = String(Math.round(loadMetronomeVolume() * 100))
    this.metronomeVolumeInput.addEventListener('input', () => {
      const volume = Number(this.metronomeVolumeInput.value) / 100
      saveMetronomeVolume(volume)
      void setMetronomeVolume(volume)
    })
    if (isTauri()) void setMetronomeVolume(loadMetronomeVolume())

    for (const input of [this.pdfBpmInput, this.pdfBeatsInput]) {
      input.addEventListener('change', () => {
        const active = this.activeTab()
        if (active?.kind === 'pdf') void this.applyPdfTempo(active, Number(this.pdfBpmInput.value), Number(this.pdfBeatsInput.value))
      })
      input.addEventListener('keydown', (e) => {
        e.stopPropagation() // typing digits here must not trigger page-nav or other window-level shortcuts
        if (e.key === 'Enter') input.blur()
        else if (e.key === 'Escape') {
          const active = this.activeTab()
          if (active?.kind === 'pdf') this.showPdfTempo(active)
          input.blur()
        }
      })
    }

    const MARKERS_KEY = 'lyrica-measure-markers-visible'
    const markersToggle = this.root.querySelector<HTMLButtonElement>('#toggle-measure-markers-btn')!
    const EYE_OPEN = icon('eye', 18)
    const EYE_OFF = icon('eye_off', 18)
    const setMarkersVisible = (visible: boolean): void => {
      this.pageContainerEl.classList.toggle('hide-measure-markers', !visible)
      markersToggle.innerHTML = visible ? EYE_OPEN : EYE_OFF
      markersToggle.setAttribute('aria-pressed', String(visible))
      markersToggle.title = visible ? 'Hide measure markers' : 'Show measure markers'
      markersToggle.classList.toggle('active', visible)
    }
    let markersVisible = true
    try {
      markersVisible = localStorage.getItem(MARKERS_KEY) !== '0'
    } catch {
      // localStorage unavailable — default stands.
    }
    setMarkersVisible(markersVisible)
    markersToggle.addEventListener('click', () => {
      markersVisible = !markersVisible
      setMarkersVisible(markersVisible)
      try {
        localStorage.setItem(MARKERS_KEY, markersVisible ? '1' : '0')
      } catch {
        // Best-effort persistence only.
      }
    })

    this.rescanMeasuresBtn.addEventListener('click', async () => {
      const active = this.activeTab()
      if (!active || active.kind !== 'pdf') return
      const count = active.calibrationOverlay.getPoints().length
      if (count > 0 && !window.confirm(`Clear and rescan all ${count} marked measure(s) for this file? This can't be undone.`)) return
      active.calibrationOverlay.clearAllPoints()
      this.syncRightPanePoints(active)
      this.rescanMeasuresBtn.disabled = true
      try {
        await this.scanMeasures(active)
      } finally {
        this.rescanMeasuresBtn.disabled = false
      }
    })

    const commitTypedZoom = (): void => {
      const percent = parseFloat(this.zoomIndicatorEl.value.replace('%', '').trim())
      const active = this.activeTab()
      if (Number.isFinite(percent) && percent > 0) this.setActiveTabZoom(percent / 100)
      else if (active) this.setZoomIndicator(active.kind === 'mscz' ? active.pageView.getZoom() : active.zoom)
    }
    this.zoomIndicatorEl.addEventListener('focus', () => this.zoomIndicatorEl.select())
    this.zoomIndicatorEl.addEventListener('keydown', (e) => {
      e.stopPropagation() // typing digits/arrows here must not trigger page-nav or other window-level shortcuts
      if (e.key === 'Enter') {
        commitTypedZoom()
        this.zoomIndicatorEl.blur()
      } else if (e.key === 'Escape') {
        const active = this.activeTab()
        if (active) this.setZoomIndicator(active.kind === 'mscz' ? active.pageView.getZoom() : active.zoom)
        this.zoomIndicatorEl.blur()
      }
    })
    this.zoomIndicatorEl.addEventListener('blur', commitTypedZoom)

    this.zoomOutBtn.addEventListener('click', () => this.zoomActiveTab(-ZOOM_STEP))
    this.zoomInBtn.addEventListener('click', () => this.zoomActiveTab(ZOOM_STEP))
    this.fitWidthBtn.addEventListener('click', () => this.fitActiveTabToWidth())
    this.fitHeightBtn.addEventListener('click', () => this.fitActiveTabToHeight())
    this.zoomResetBtn.addEventListener('click', () => this.resetActiveTabZoom())
    this.bookModeBtn.addEventListener('click', () => void this.setDisplayModeForActiveTab({ book: !this.activeTab()?.bookMode }))
    this.scrollModeBtn.addEventListener('click', () => void this.setDisplayModeForActiveTab({ scroll: !this.activeTab()?.scrollMode }))
    this.wideLayoutBtn.addEventListener('click', () => {
      const active = this.activeTab()
      if (active?.kind === 'mscz') void this.setWideLayoutForActiveTab(!active.wideLayout)
    })

    /** Ctrl/Cmd+scroll zooms the active tab's page, like a PDF viewer or image editor — matches the gesture users expect instead of scrolling the page area. */
    this.pageContainerEl.addEventListener(
      'wheel',
      (e) => {
        if (!e.ctrlKey && !e.metaKey) return
        e.preventDefault()
        this.zoomActiveTab(e.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP)
      },
      { passive: false },
    )

    /**
     * A click on the empty area around the page (outside every page-stage)
     * clears the selection/loop — clicks *on* a page are handled by its own
     * SelectionOverlay/CalibrationOverlay (click = seek, drag = select).
     * `.book-spread` is excluded because the spread wrapper itself carries
     * `.page-stage` for `.mscz` tabs, though the gap between its two pages
     * is still "outside the page".
     */
    this.pageContainerEl.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return
      const target = e.target as Element | null
      if (target?.closest('.page-stage:not(.book-spread)')) return
      const active = this.activeTab()
      if (active) void this.clearSelection(active)
    })

    this.playBtn.addEventListener('click', () => this.togglePlayPause())
    this.stopBtn.addEventListener('click', () => void this.stopActive())

    /** Spacebar toggles play/pause for the active tab, like a standard media player — same logic as the Play button's own click handler. */
    window.addEventListener('keydown', (e) => {
      if (e.key !== ' ' && e.code !== 'Space') return
      const target = e.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'BUTTON' || target.tagName === 'SELECT')) return
      if (!this.isVisible()) return
      e.preventDefault()
      this.togglePlayPause()
    })

    /** Escape puts down the active marker tool if there is one, else stops playback outright, like the Stop button — a distinct action from Space's play/pause toggle. */
    window.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return
      const target = e.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return
      if (!this.isVisible()) return
      if (this.markerOverlay.activeTool) {
        this.markerOverlay.setTool(null)
        return
      }
      void this.stopActive()
    })

    /** T / G pick up the text / fingering marker tool (pressing it again puts it down). G rather than F, which is already zen mode. */
    window.addEventListener('keydown', (e) => {
      const tool: MarkerTool | null = e.key === 't' || e.key === 'T' ? 'text' : e.key === 'g' || e.key === 'G' ? 'fingering' : null
      if (!tool || e.ctrlKey || e.metaKey || e.altKey) return
      const target = e.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return
      if (!this.isVisible() || !this.markerOverlay.available) return
      e.preventDefault()
      this.toggleMarkerTool(tool)
    })

    /** F toggles zen mode (hide toolbar/sidebar/tab-bar, sheet only) — every other shortcut keeps working since they're all window-level listeners gated on isVisible(), never on whether the now-hidden controls are present in the DOM. */
    window.addEventListener('keydown', (e) => {
      if (e.key !== 'f' && e.key !== 'F') return
      const target = e.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return
      if (!this.isVisible()) return
      e.preventDefault()
      this.toggleZenMode()
    })

    /** M toggles the metronome — same checkbox the Metronome label already drives, just reachable without clicking it. */
    window.addEventListener('keydown', (e) => {
      if (e.key !== 'm' && e.key !== 'M') return
      const target = e.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return
      if (!this.isVisible()) return
      if (this.metronomeBtn.disabled) return
      e.preventDefault()
      this.setMetronomeOn(!this.metronomeOn)
    })

    if (isTauri()) {
      // Desktop: use the native file dialog instead of the plain HTML file
      // input. `<input type="file">` never exposes the real filesystem path
      // (a deliberate browser security restriction), so files opened that way
      // couldn't be recorded in the recent-files list (no `path` to record) —
      // confirmed as the cause of PDFs (and .mscz files) never showing up there
      // when opened via this picker rather than drag-drop. The dialog plugin's
      // `open()` returns the real path, same as a dropped file's path.
      this.libraryBtn.hidden = false
      this.emptyLibraryBtn.hidden = false
    } else {
      this.openFileBtn.hidden = false
      this.emptyOpenBtn.hidden = false
      this.openFileBtn.addEventListener('click', () => this.fileInput.click())
      this.emptyOpenBtn.addEventListener('click', () => this.fileInput.click())
      this.fileInput.addEventListener('change', async () => {
        const file = this.fileInput.files?.[0]
        if (!file) return
        const bytes = new Uint8Array(await file.arrayBuffer())
        await this.openBytes(bytes, file.name, null)
      })
    }

    this.prevBtn.addEventListener('click', () => this.goToPrevPage())
    this.nextBtn.addEventListener('click', () => this.goToNextPage())

    this.gotoMeasureBtn.addEventListener('click', () => this.goToMeasureFromInput())
    this.gotoMeasureInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') this.goToMeasureFromInput()
    })

    /** Left/Right arrow keys navigate pages, like a standard document viewer — ignored while a text input/button/select has focus (arrow keys have native meaning there: caret movement, button/option navigation). */
    window.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
      const target = e.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'BUTTON' || target.tagName === 'SELECT')) return
      if (!this.isVisible()) return
      e.preventDefault()
      if (e.key === 'ArrowLeft') this.goToPrevPage()
      else this.goToNextPage()
    })

    if (isTauri()) {
      // Desktop: dropped paths come from the OS, read as bytes via tauri-plugin-fs.
      // (dynamic imports keep these Tauri-only packages out of the web/server bundle)
      Promise.all([import('@tauri-apps/api/webview'), import('@tauri-apps/plugin-fs')]).then(
        ([{ getCurrentWebview }, { readFile }]) => {
          getCurrentWebview().onDragDropEvent(async (event) => {
            if (!this.isVisible()) return
            if (event.payload.type === 'enter' || event.payload.type === 'over') {
              this.dropOverlay.style.display = 'flex'
              return
            }
            this.dropOverlay.style.display = 'none'
            if (event.payload.type !== 'drop') return

            const path = event.payload.paths.find(isOpenableFile) ?? event.payload.paths[0]
            if (!path) return
            const bytes = await readFile(path)
            const filename = path.split(/[/\\]/).pop() ?? path
            await this.openBytes(bytes, filename, path)
          })
        },
      )
    } else {
      // Web/server: read dropped bytes client-side via the browser's DataTransfer API.
      window.addEventListener('dragover', (e) => {
        if (!this.isVisible()) return
        e.preventDefault()
        this.dropOverlay.style.display = 'flex'
      })
      window.addEventListener('dragleave', (e) => {
        if (!this.isVisible()) return
        if (e.target === document.documentElement || e.relatedTarget === null) {
          this.dropOverlay.style.display = 'none'
        }
      })
      window.addEventListener('drop', async (e) => {
        if (!this.isVisible()) return
        e.preventDefault()
        this.dropOverlay.style.display = 'none'
        const file = e.dataTransfer?.files[0]
        if (!file) return
        const bytes = new Uint8Array(await file.arrayBuffer())
        await this.openBytes(bytes, file.name, null)
      })
    }

    // Manual test hooks retained for Playwright/manual verification during development.
    ;(window as unknown as { __lyricaOpenBytes: (bytes: Uint8Array, filename: string) => Promise<void> }).__lyricaOpenBytes = (
      bytes: Uint8Array,
      filename: string,
    ) => this.openBytes(bytes, filename, null)
    ;(window as unknown as { __lyricaPageView: () => PageDisplay | null }).__lyricaPageView = () => {
      const active = this.activeTab()
      return active?.kind === 'mscz' ? active.pageView : null
    }
    ;(window as unknown as { __lyricaGetTimeline: () => Timeline | null }).__lyricaGetTimeline = () => {
      const active = this.activeTab()
      return active?.kind === 'mscz' ? active.timeline : null
    }
  }

  /** Called every time a file finishes opening and is recorded as a recent file. */
  onFileOpened(callback: () => void): void {
    this.onFileOpenedCallback = callback
  }

  hasTabs(): boolean {
    return this.tabs.size > 0
  }

  /** Where `tab`'s head is, in `SessionTab.position` terms. */
  private sessionPosition(tab: TabState): number {
    const times =
      tab.kind === 'mscz' ? (tab.timeline?.events ?? []).map((e) => e.time_ms) : tab.calibrationOverlay.getPoints().map((p) => p.time_ms)
    let index = 0
    for (let i = 0; i < times.length && times[i] <= tab.headMs; i++) index = i
    return index
  }

  /** Writes the open files and their head positions to storage — a no-op while a restore is still opening them, which would otherwise save a partial list. */
  private persistSession(): void {
    if (!isTauri() || this.restoringSession) return
    const withPath = Array.from(this.tabs.values()).filter((t) => t.path !== null)
    const active = this.activeTab()
    saveSession({
      tabs: withPath.map((t) => ({ path: t.path!, position: this.sessionPosition(t) })),
      activePath: active?.path ?? null,
    })
  }

  /**
   * Reopens the files (and head positions) the app was last closed with,
   * showing the one that was active. Files that no longer open are skipped.
   * Returns how many tabs came back.
   */
  async restoreSession(session: Session): Promise<number> {
    this.restoringSession = true
    try {
      for (const saved of session.tabs) {
        await this.openPath(saved.path)
        const tab = Array.from(this.tabs.values()).find((t) => t.path === saved.path)
        if (!tab) continue
        const times =
          tab.kind === 'mscz' ? (tab.timeline?.events ?? []).map((e) => e.time_ms) : tab.calibrationOverlay.getPoints().map((p) => p.time_ms)
        const ms = times[saved.position]
        if (ms !== undefined && this.activeHash === tab.fileHash) await this.seekActive(tab, ms)
        else if (ms !== undefined) tab.headMs = ms
      }
      const active = Array.from(this.tabs.values()).find((t) => t.path === session.activePath)
      if (active) await this.switchToTab(active.fileHash)
    } finally {
      this.restoringSession = false
      this.persistSession()
    }
    return this.tabs.size
  }

  private isVisible(): boolean {
    return this.root.style.display !== 'none'
  }

  setVisible(visible: boolean): void {
    this.root.style.display = visible ? '' : 'none'
  }

  /** Shows the pieces list, and the sidebar column only while there is something in it — a single-piece score has no use for an empty 260px gutter. */
  private setPieces(pieces: Piece[] | null): void {
    this.piecesIndex.setPieces(pieces)
    this.root.classList.toggle('no-sidebar', (pieces?.length ?? 0) <= 1)
  }

  private activeTab(): TabState | null {
    return this.activeHash ? this.tabs.get(this.activeHash) ?? null : null
  }

  /**
   * Mounts `cursorBoxEl`/`headMarker.el` onto whichever concrete page-stage
   * is currently showing `page` for `tab` — a no-op if that stage isn't
   * found (shouldn't happen for an mscz tab whose pageView already contains
   * `page`, but `stageFor` returning `null` is treated as "nothing to mount
   * onto" rather than throwing). In single-page mode this is always the same
   * one stage; in book mode it's whichever of the two sides actually holds
   * `page`, since the two sides are never on the same page as each other.
   */
  private mountOverlaysOnPage(tab: MsczTabState, page: number): void {
    const stage = tab.pageView.stageFor(page)
    if (!stage) return
    if (this.cursorBoxEl.parentElement !== stage) stage.appendChild(this.cursorBoxEl)
    if (this.headMarker.el.parentElement !== stage) stage.appendChild(this.headMarker.el)
  }

  /** Native page width/height (from the given page's own rendered SVG viewBox) for `tab` — the basis for the cursor box/head marker's percentage-of-page positioning. Falls back to 1 (avoids a divide-by-zero NaN) if that page isn't currently rendered anywhere. */
  private pageSize(tab: MsczTabState, page: number): { width: number; height: number } {
    const svg = tab.pageView.stageFor(page)?.querySelector('svg')
    const viewBox = svg?.getAttribute('viewBox')?.split(' ')
    if (!viewBox || viewBox.length < 4) return { width: 1, height: 1 }
    return { width: parseFloat(viewBox[2]) || 1, height: parseFloat(viewBox[3]) || 1 }
  }

  /** Every pane currently mounted for `tab`: the primary one, then `extraPanes` (book mode's right page, or scroll mode's remaining pages). */
  private pdfPanes(tab: PdfTabState): PdfPane[] {
    return [{ canvasContainer: tab.canvasContainer, calibrationOverlay: tab.calibrationOverlay, currentPage: tab.primaryPage }, ...tab.extraPanes]
  }

  /** The pane showing `page`, if any — mirrors `.mscz`'s `PageDisplay.stageFor`; panes are never on the same page as each other. */
  private pdfPaneFor(tab: PdfTabState, page: number): PdfPane | null {
    return this.pdfPanes(tab).find((p) => p.currentPage === page) ?? null
  }

  /** Sets the "currently playing" highlight on whichever pane holds `page`, clearing it on every other pane — a point only ever plays on one page at a time. */
  private setPdfPlayingIndex(tab: PdfTabState, page: number, itemIndex: number | null): void {
    for (const pane of this.pdfPanes(tab)) pane.calibrationOverlay.setPlayingIndex(pane.currentPage === page ? itemIndex : null)
  }

  /** Scroll mode only: brings `el` (the playback cursor/head marker) into view if it has drifted out of the visible part of the page area. */
  private revealIfOffscreen(tab: TabState, el: HTMLElement): void {
    if (!tab.scrollMode) return
    const area = this.pageContainerEl.getBoundingClientRect()
    const r = el.getBoundingClientRect()
    const m = 60
    if (r.top >= area.top + m && r.bottom <= area.bottom - m && r.left >= area.left + m && r.right <= area.right - m) return
    el.scrollIntoView({ block: 'center', inline: 'center' })
  }

  private renderTabBar(): void {
    const tabInfos: TabInfo[] = Array.from(this.tabs.values()).map((t) => ({ fileHash: t.fileHash, title: t.title, kind: t.kind }))
    this.tabBar.setTabs(tabInfos, this.activeHash)
  }

  /**
   * Converts a drag-selected elid range to a `[loop_start_ms, loop_end_ms]`
   * pair in the timeline's flattened (1.0x) space, for `setLoopRegion`.
   * `loop_end_ms` is the start time of the event *after* the last matching
   * one (or the timeline's duration if the selection reaches the end), so the
   * loop plays out the full duration of the last selected measure rather than
   * cutting off at its start.
   */
  private loopRegionForSelection(timeline: Timeline, range: MeasureRange, headMs: number): [number, number] | null {
    return loopRegionForElidRange(timeline, range.startElid, range.endElid, headMs)
  }

  private async setLoop(range: MeasureRange | null): Promise<void> {
    const active = this.activeTab()
    if (!active || active.kind !== 'mscz') return
    active.loopRegion = (active.timeline && range && this.loopRegionForSelection(active.timeline, range, active.headMs)) || null
    this.loopStatusEl.textContent = active.loopRegion ? 'Looping selected measures' : ''
    await setLoopRegion(active.loopRegion)
  }

  /**
   * Same idea as `loopRegionForSelection`, but over calibration points
   * instead of `TimelineEvent`s — calibration points are "converting the PDF
   * to .mscz, but only the measure-boundary part," so this mirrors
   * `loopRegionForSelection`'s "end at the start of the next item after the
   * selection" rule exactly, just against `points[]`/`time_ms` instead of
   * `timeline.events[]`.
   */
  private loopRegionForPointRange(points: CalibrationPoint[], range: PointRange): [number, number] | null {
    if (points.length === 0) return null
    const startMs = points[range.startIndex]?.time_ms
    if (startMs === undefined) return null
    const last = points[points.length - 1].time_ms
    const measureMs = points.length >= 2 ? last - points[points.length - 2].time_ms : 2000
    const endMs = points[range.endIndex + 1]?.time_ms ?? last + measureMs
    return [startMs, endMs]
  }

  private async setPdfLoop(range: PointRange | null): Promise<void> {
    const active = this.activeTab()
    if (!active || active.kind !== 'pdf') return
    const points = active.calibrationOverlay.getPoints()
    active.loopRegion = (range && this.loopRegionForPointRange(points, range)) || null
    this.loopStatusEl.textContent = active.loopRegion
      ? `Looping measures ${range!.startIndex}-${range!.endIndex}`
      : ''
    await setLoopRegion(active.loopRegion)
  }

  /** Shows the staff selector only for a `.mscz` with a multi-staff part (a single-staff score has nothing to choose), reflecting that tab's choice. */
  private updateStaffControls(tab: TabState | null): void {
    const selectable = tab?.kind === 'mscz' && tab.staffRoles.includes('upper') && tab.staffRoles.includes('lower')
    this.staffGroupEl.style.display = selectable ? 'inline-flex' : 'none'
    for (const [mode, btn] of Object.entries(this.staffButtons)) {
      setPressed(btn, tab?.kind === 'mscz' && tab.staffMode === mode)
    }
  }

  private async applyStaffMode(tab: MsczTabState): Promise<void> {
    try {
      await setEnabledTracks(enabledTracksFor(tab.staffRoles, tab.staffMode))
    } catch (e) {
      console.error('Failed to set the playing staves:', e)
    }
  }

  private async setStaffMode(mode: StaffMode): Promise<void> {
    const active = this.activeTab()
    if (!active || active.kind !== 'mscz') return
    active.staffMode = mode
    this.updateStaffControls(active)
    await this.applyStaffMode(active)
  }

  /** Shows the chord toggle only for a `.mscz` that has chord symbols (nothing to switch otherwise), reflecting that tab's choice. */
  private updateChordControls(tab: TabState | null): void {
    const available = tab?.kind === 'mscz' && tab.chordStreams.length > 0
    this.chordGroupEl.style.display = available ? 'inline-flex' : 'none'
    const on = available && tab.playChords
    setPressed(this.chordBtn, on)
    this.chordBtn.title = on
      ? 'Chord symbols are playing — click to mute them (the symbols stay on the page)'
      : 'Chord symbols are silent — click to play them as chords'
  }

  /** Always sent — an empty list un-mutes whatever the previous tab muted. */
  private async applyChordPlayback(tab: MsczTabState): Promise<void> {
    try {
      await setMutedStreams(tab.playChords ? [] : tab.chordStreams)
    } catch (e) {
      console.error('Failed to set chord-symbol playback:', e)
    }
  }

  private async toggleChords(): Promise<void> {
    const active = this.activeTab()
    if (!active || active.kind !== 'mscz' || active.chordStreams.length === 0) return
    active.playChords = !active.playChords
    this.updateChordControls(active)
    await this.applyChordPlayback(active)
  }

  private setSpeed(speed: number): void {
    const active = this.activeTab()
    if (active) active.speed = speed
    for (const [value, btn] of Object.entries(this.speedButtons)) {
      setPressed(btn, Number(value) === speed)
    }
    void setPlaybackSpeed(speed)
  }

  private jumpToMeasure(measureIndex: number): void {
    const active = this.activeTab()
    if (!active) return
    if (active.kind === 'mscz') {
      if (!active.timeline) return
      const event = active.timeline.events.find((e) => e.measure_index === measureIndex)
      if (!event) return
      if (!active.pageView.stageFor(event.page)) {
        void active.pageView.showPage(event.page)
      }
      return
    }
    const point = active.calibrationOverlay.getPoints().find((p) => p.measure === measureIndex)
    if (!point) return
    if (!this.pdfPaneFor(active, point.page)) void this.showPdfPage(active, point.page)
  }

  /**
   * Pieces (unlike markers) are detected from the raw .mscx XML in document
   * order (crates/core/src/pieces.rs), the same index space as webmscore's
   * *printed, non-unrolled* `measurePositions().elements[]` — i.e. `elid`
   * space, not `TimelineEvent.measure_index`'s unrolled-events space. These
   * two numbers only coincide before any repeat has played; past the first
   * repeat they diverge, so a piece boundary must be looked up by
   * `source_elid`, not `measure_index`, or jumps land on the wrong page for
   * every piece after the first repeat anywhere earlier in the file.
   */
  private jumpToElid(elid: number): void {
    const active = this.activeTab()
    if (!active || active.kind !== 'mscz' || !active.timeline) return
    const event = active.timeline.events.find((e) => e.source_elid === elid)
    if (!event) return
    if (!active.pageView.stageFor(event.page)) {
      void active.pageView.showPage(event.page)
    }
  }

  /**
   * Stops the shared Rust player for every tab switch — the backend has no
   * per-tab state (one global `Player`), so a tab that was mid-play or paused
   * loses that backend state the moment another tab's audio needs the engine.
   * `departing`'s transportState is forced back to 'stopped' (but its `headMs`
   * is left untouched — it's purely a frontend position, not something
   * stopMidi() can meaningfully preserve) so reactivating it later starts
   * fresh rather than claiming to still be paused.
   */
  private async stopAudioForTabSwitch(departing?: TabState): Promise<void> {
    await stopMidi()
    this.msczCursor.stop()
    this.pdfCursor.stop()
    if (departing) departing.transportState = 'stopped'
    this.playBtn.disabled = true
    this.stopBtn.disabled = true
  }

  /** Mounts `tab.pageContainer` as the visible page, restores its UI state (speed/loop/selection), and re-points the shared panels. */
  private async activateTab(tab: TabState): Promise<void> {
    this.activeHash = tab.fileHash
    this.pageContainerEl.innerHTML = ''
    this.pageContainerEl.appendChild(tab.pageContainer)
    this.emptyStateEl.style.display = 'none'
    // A remounted scroll-mode strip starts at scrollTop 0 — return to the page the user was on.
    if (tab.scrollMode) {
      if (tab.kind === 'pdf') void this.showPdfScrollPage(tab, tab.currentPage)
      else void tab.pageView.showPage(tab.pageView.page)
    }

    this.titleEl.textContent = tab.title
    this.titleEl.title = tab.title
    this.statusEl.textContent = ''
    this.controlbarEl.hidden = false
    this.calibrationStatusEl.textContent = ''
    this.pdfControlsEl.style.display = tab.kind === 'pdf' ? 'flex' : 'none'
    this.pdfTempoGroupEl.style.display = tab.kind === 'pdf' ? 'inline-flex' : 'none'
    if (tab.kind === 'pdf') this.showPdfTempo(tab)
    this.transportEl.style.display = 'flex'
    this.zoomGroupEl.style.display = 'flex'
    setPressed(this.bookModeBtn, tab.bookMode)
    setPressed(this.scrollModeBtn, tab.scrollMode)
    this.updateBookModeAvailability(tab)
    // Re-flowing the page is a .mscz thing (a PDF's pages are fixed), and needs the desktop shell's Rust side.
    this.wideLayoutBtn.hidden = tab.kind !== 'mscz' || !isTauri()
    setPressed(this.wideLayoutBtn, tab.kind === 'mscz' && tab.wideLayout)
    void this.loadRatingForTab(tab)
    // "untracked-" tabs have no stable file_hash (desktop hashing failed, or
    // running outside Tauri), so there's nothing to persist markers under.
    const markerHash = tab.fileHash.startsWith('untracked-')
      ? null
      : tab.kind === 'mscz' && tab.wideLayout
        ? `${tab.fileHash}-wide` // markers are page positions, which only mean something in the layout they were placed on
        : tab.fileHash
    this.markerToolsEl.style.display = markerHash ? 'flex' : 'none'
    void this.markerOverlay.setTab(tab.pageContainer, markerHash, this.markerHostFor(tab))

    if (tab.kind === 'mscz') {
      this.cursorBoxEl.style.display = 'none'
      this.mountOverlaysOnPage(tab, tab.pageView.page)
      tab.transportState = 'stopped'

      // PageView's onPageChange callback (which normally drives this) is
      // gated on `activeHash === tabState.fileHash` — but openMsczBytes's
      // initial `showPage(0)` runs *before* activateTab ever sets activeHash,
      // so that first call is silently skipped and SelectionOverlay never
      // gets its measure boxes for the page shown on open. Syncing it
      // directly here (now that activeHash is correctly set, line 1 of this
      // function) guarantees it's populated every time the tab becomes
      // active, independent of that callback's timing.
      const positions = tab.pageView.getPositions()
      if (positions) tab.selectionOverlay.resync(positions.elements, tab.pageView.page)

      this.navEl.style.display = tab.pageView.pages > 1 ? 'flex' : 'none'
      this.pageIndicatorEl.textContent = `Page ${tab.pageView.page + 1} / ${tab.pageView.pages}`
      this.prevBtn.disabled = tab.pageView.page <= 0
      this.nextBtn.disabled = tab.pageView.page >= tab.pageView.pages - 1
      this.selectionStatusEl.textContent = tab.selection
        ? this.msczSelectionText(tab.selection)
        : ''
      this.loopStatusEl.textContent = tab.loopRegion ? 'Looping selected measures' : ''
      this.setZoomIndicator(tab.pageView.getZoom())
      this.zoomOutBtn.disabled = tab.pageView.getZoom() <= MIN_ZOOM
      this.zoomInBtn.disabled = tab.pageView.getZoom() >= MAX_ZOOM

      this.msczCursor.setItems(tab.timeline?.events ?? null)
      this.pdfCursor.setItems(null)
      this.setPieces(tab.pieces)

      const hasAudio = tab.timeline !== null
      this.renderTransportButtons(tab.transportState, hasAudio)
      for (const btn of Object.values(this.speedButtons)) btn.disabled = !hasAudio
      this.metronomeBtn.disabled = !hasAudio

      if (hasAudio) {
        this.setSpeed(tab.speed)
        tab.midiBytes ??= await getMidi(tab.score)
        await loadMidi(tab.midiBytes)
        await setLoopRegion(tab.loopRegion)
        await setMetronomeEnabled(this.metronomeOn)
        await this.applyStaffMode(tab)
        await this.applyChordPlayback(tab)
        this.updateMsczHeadMarker(tab)
      }
      this.updateStaffControls(tab)
      this.updateChordControls(tab)
    } else {
      tab.canvasContainer.appendChild(this.headMarker.el)
      tab.transportState = 'stopped'
      this.selectionStatusEl.textContent = tab.selectedRange
        ? `Selected measures ${tab.selectedRange.startIndex}-${tab.selectedRange.endIndex}`
        : ''
      this.loopStatusEl.textContent = tab.loopRegion ? 'Looping measures' : ''
      this.calibrationStatusEl.textContent = this.measureStatusText(tab)
      this.setZoomIndicator(tab.zoom)
      this.zoomOutBtn.disabled = tab.zoom <= PDF_MIN_ZOOM
      this.zoomInBtn.disabled = tab.zoom >= PDF_MAX_ZOOM

      this.msczCursor.setItems(null)
      this.pdfCursor.setItems(tab.calibrationOverlay.getPoints())
      this.setPieces(null) // pieces index is .mscz-only — no raw XML to detect boundaries from in a PDF

      this.navEl.style.display = tab.pageCount > 1 ? 'flex' : 'none'
      this.pageIndicatorEl.textContent = `Page ${tab.currentPage + 1} / ${tab.pageCount}`
      this.prevBtn.disabled = tab.currentPage <= 0
      this.nextBtn.disabled = tab.currentPage >= tab.pageCount - 1
      // Re-render on every reactivation rather than trusting the previously
      // mounted canvas: pdf.js's PDFPageProxy caches per-page render state
      // internally, and a concurrent render from autoScanBarlines (which runs
      // in the background across every page right after a PDF is opened) can
      // land mid-flight while this tab is inactive, leaving the visible canvas
      // blank on the next switch-back. Cheap enough to always redo — a single
      // page re-render, not the whole document.
      await this.showPdfPage(tab, tab.currentPage)
      this.updatePdfHeadMarker(tab)

      const hasAudio = tab.points.length >= 2
      this.renderTransportButtons(tab.transportState, hasAudio)
      for (const btn of Object.values(this.speedButtons)) btn.disabled = !hasAudio
      this.metronomeBtn.disabled = !hasAudio
      this.updateStaffControls(null)
      this.updateChordControls(null)

      if (hasAudio) {
        this.setSpeed(tab.speed)
        await this.loadPdfTabTempoMap(tab)
        await setLoopRegion(tab.loopRegion)
        await setMetronomeEnabled(this.metronomeOn)
      }
    }

    this.renderTabBar()
  }

  /** Derives and loads the tempo map for a PDF tab's current calibration points, for metronome-only playback. */
  private async loadPdfTabTempoMap(tab: PdfTabState): Promise<void> {
    const durationMs = Math.max(...tab.points.map((p) => p.time_ms)) + pdfMeasureMs(tab)
    await loadPdfTempoMap(tab.points, tab.numerator, durationMs)
  }

  private showPdfTempo(tab: PdfTabState): void {
    this.pdfBpmInput.value = String(Math.round(tab.bpm))
    this.pdfBeatsInput.value = String(tab.numerator)
  }

  /**
   * Sets a PDF's tempo: re-spaces its measures one measure-at-this-tempo
   * apart (what the metronome and cursor run on), keeping the head and any
   * loop on the same measures, and saves it. A running playback is stopped —
   * the engine only picks up a new tempo map on the next play.
   */
  private async applyPdfTempo(tab: PdfTabState, bpm: number, beats: number): Promise<void> {
    const clean = {
      bpm: Number.isFinite(bpm) && bpm > 0 ? Math.min(400, Math.max(20, Math.round(bpm))) : tab.bpm,
      numerator: Number.isFinite(beats) && beats >= 1 ? Math.min(16, Math.round(beats)) : tab.numerator,
    }
    if (clean.bpm === tab.bpm && clean.numerator === tab.numerator) {
      this.showPdfTempo(tab)
      return
    }
    if (this.activeHash === tab.fileHash && tab.transportState !== 'stopped') await this.stopActive()

    const before = tab.calibrationOverlay.getPoints()
    tab.bpm = clean.bpm
    tab.numerator = clean.numerator
    tab.calibrationOverlay.retime(pdfMeasureMs(tab))
    this.syncRightPanePoints(tab)
    const after = tab.calibrationOverlay.getPoints()
    tab.headMs = remapPointTime(tab.headMs, before, after)
    if (tab.loopRegion) {
      const [start, end] = tab.loopRegion
      tab.loopRegion = [remapPointTime(start, before, after), remapPointTime(end, before, after)]
    }
    this.showPdfTempo(tab)

    if (!tab.fileHash.startsWith('untracked-')) {
      void savePdfTempo(tab.fileHash, { bpm: tab.bpm, beats_per_measure: tab.numerator }).catch((e) =>
        console.error('Failed to save PDF tempo:', e),
      )
    }
    if (this.activeHash !== tab.fileHash) return
    this.pdfCursor.setItems(after)
    this.updatePdfHeadMarker(tab)
    if (after.length >= 2) {
      await this.loadPdfTabTempoMap(tab)
      await setLoopRegion(tab.loopRegion)
    }
  }

  /** Measures are placed entirely by the CV auto-detector now (see `CalibrationOverlay`'s module docs) — this just reports the count, not an editable-mode status. */
  private measureStatusText(tab: PdfTabState): string {
    return `${tab.points.length} measure(s) detected.`
  }

  /** Shows/loads the current tab's "knowledge level" rating in the status bar — hidden entirely for a tab with no stable file_hash (desktop hashing failed, or running outside Tauri), since rating has nothing to key off. */
  private async loadRatingForTab(tab: TabState): Promise<void> {
    if (!isTauri() || tab.fileHash.startsWith('untracked-')) {
      this.ratingMountEl.style.display = 'none'
      this.pinBtn.hidden = true
      return
    }
    this.ratingMountEl.style.display = 'inline-flex'
    void this.loadPinForTab(tab)
    let level: KnowledgeLevel | null = null
    try {
      level = await getKnowledgeLevel(tab.fileHash)
    } catch (e) {
      console.error('Failed to load knowledge level:', e)
    }
    if (this.activeHash !== tab.fileHash) return // tab switched again while this was in flight
    this.ratingStars.setLevel(level)
  }

  /** Syncs the pin button to whether `tab` is in the pinned list. */
  private async loadPinForTab(tab: TabState): Promise<void> {
    this.pinBtn.hidden = tab.path === null
    if (tab.path === null) return
    let pinned = false
    try {
      pinned = (await listPinnedFiles()).some((p) => p.file_hash === tab.fileHash)
    } catch (e) {
      console.error('Failed to load pinned files:', e)
    }
    if (this.activeHash !== tab.fileHash) return // tab switched again while this was in flight
    this.renderPinButton(pinned)
  }

  private renderPinButton(pinned: boolean): void {
    this.pinBtn.classList.toggle('pinned', pinned)
    this.pinBtn.setAttribute('aria-pressed', String(pinned))
    this.pinBtn.title = pinned ? 'Unpin from the library' : 'Pin to the top of the library'
    this.pinBtn.setAttribute('aria-label', this.pinBtn.title)
    this.pinBtn.innerHTML = icon('push_pin', 18)
  }

  private async togglePinForActiveTab(): Promise<void> {
    const active = this.activeTab()
    if (!active || active.path === null || active.fileHash.startsWith('untracked-')) return
    const pin = !this.pinBtn.classList.contains('pinned')
    try {
      if (pin) await pinFile(active.path, active.fileHash, active.title)
      else await unpinFile(active.fileHash)
    } catch (e) {
      console.error('Failed to toggle pin:', e)
      return
    }
    if (this.activeHash === active.fileHash) this.renderPinButton(pin)
  }

  private async handleRatingChange(level: KnowledgeLevel | null): Promise<void> {
    const active = this.activeTab()
    if (!active || active.fileHash.startsWith('untracked-')) return
    try {
      const applied = await setKnowledgeLevel(active.fileHash, level)
      this.ratingStars.setLevel(applied)
    } catch (e) {
      console.error('Failed to set knowledge level:', e)
    }
  }

  /** Shows `zoom` (a 1.0 = 100% fraction) in the editable zoom field. */
  private setZoomIndicator(zoom: number): void {
    this.zoomIndicatorEl.value = `${Math.round(zoom * 100)}%`
  }

  /** Applies a typed zoom (1.0 = 100%) to the active tab, clamped to that kind's range; the field is re-synced to whatever was actually applied. */
  private setActiveTabZoom(zoom: number): void {
    const active = this.activeTab()
    if (!active) return
    if (active.kind === 'mscz') {
      active.pageView.setZoom(zoom)
    } else {
      this.setPdfZoom(active, zoom)
    }
  }

  private setPdfZoom(tab: PdfTabState, zoom: number): void {
    tab.zoom = Math.min(PDF_MAX_ZOOM, Math.max(PDF_MIN_ZOOM, zoom))
    this.setZoomIndicator(tab.zoom)
    this.zoomOutBtn.disabled = tab.zoom <= PDF_MIN_ZOOM
    this.zoomInBtn.disabled = tab.zoom >= PDF_MAX_ZOOM
    if (tab.scrollMode) this.relayoutPdfScroll(tab)
    else void this.showPdfPage(tab, tab.currentPage)
  }

  /** Zooms the active tab (either kind) by `delta` (positive = in, negative = out) — shared by the +/- buttons and ctrl+wheel. */
  private zoomActiveTab(delta: number): void {
    const active = this.activeTab()
    if (!active) return
    if (active.kind === 'mscz') {
      active.pageView.setZoom(active.pageView.getZoom() + delta)
    } else {
      this.setPdfZoom(active, active.zoom + delta * (PDF_ZOOM_STEP / ZOOM_STEP))
    }
  }

  /** `.page-area`'s content box, minus its own padding — the space a fit-to-width/height zoom should fill. */
  private pageAreaAvailableSize(): { width: number; height: number } {
    const style = getComputedStyle(this.pageContainerEl)
    const paddingX = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight)
    const paddingY = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom)
    return {
      width: this.pageContainerEl.clientWidth - paddingX,
      height: this.pageContainerEl.clientHeight - paddingY,
    }
  }

  /**
   * PDF zoom isn't a pure CSS scale (unlike .mscz's SVG) — every zoom change
   * re-renders the canvas at a new resolution via showPdfPage, so there's no
   * live viewBox to read a native aspect ratio from the way PageView does.
   * Backs it out instead from the *currently mounted* canvas's own pixel size
   * together with the zoom it was rendered at (canvas.width/height already
   * bakes in devicePixelRatio too, which cancels out of the ratio).
   */
  private pdfNativeAspectRatio(tab: PdfTabState): number | null {
    const canvas = tab.canvasContainer.querySelector('canvas')
    if (!canvas || canvas.width <= 0 || canvas.height <= 0) return tab.aspects?.[0] ?? null
    return canvas.width / canvas.height
  }

  private fitActiveTabToWidth(): void {
    const active = this.activeTab()
    if (!active) return
    const { width } = this.pageAreaAvailableSize()
    if (active.kind === 'mscz') {
      active.pageView.setZoomToWidth(width)
    } else {
      // Book mode shows two pages side by side, so each gets half the
      // available width — same halving BookPageView.setZoomToWidth does
      // for .mscz's own book mode.
      const availableWidth = active.bookMode ? width / 2 : width // scroll+book (horizontal strip) also shows ~two pages across
      this.setPdfZoom(active, availableWidth / PDF_BASE_WIDTH)
    }
  }

  private fitActiveTabToHeight(): void {
    const active = this.activeTab()
    if (!active) return
    const { height } = this.pageAreaAvailableSize()
    if (active.kind === 'mscz') {
      active.pageView.setZoomToHeight(height)
    } else {
      const aspect = this.pdfNativeAspectRatio(active)
      if (!aspect) return
      const renderedHeightAtZoom1 = PDF_BASE_WIDTH / aspect
      this.setPdfZoom(active, height / renderedHeightAtZoom1)
    }
  }

  private resetActiveTabZoom(): void {
    const active = this.activeTab()
    if (!active) return
    if (active.kind === 'mscz') active.pageView.setZoom(1)
    else this.setPdfZoom(active, 1)
  }

  private async switchToTab(fileHash: string): Promise<void> {
    if (fileHash === this.activeHash) return
    const tab = this.tabs.get(fileHash)
    if (!tab) return
    await this.stopAudioForTabSwitch(this.activeTab() ?? undefined)
    await this.activateTab(tab)
    this.persistSession()
  }

  private closeTab(fileHash: string): void {
    const tab = this.tabs.get(fileHash)
    if (!tab) return
    if (tab.kind === 'mscz') {
      tab.selectionOverlay.destroy()
      tab.score.destroy()
    } else {
      tab.calibrationOverlay.destroy()
      this.teardownPdfExtras(tab)
    }
    this.tabs.delete(fileHash)

    if (this.activeHash === fileHash) {
      this.activeHash = null
      const next = this.tabs.values().next().value as TabState | undefined
      if (next) {
        void this.stopAudioForTabSwitch().then(() => this.activateTab(next))
      } else {
        void this.stopAudioForTabSwitch()
        this.pageContainerEl.innerHTML = ''
        this.pageContainerEl.appendChild(this.emptyStateEl)
        this.emptyStateEl.style.display = 'flex'
        this.navEl.style.display = 'none'
        this.transportEl.style.display = 'none'
        this.zoomGroupEl.style.display = 'none'
        this.pdfControlsEl.style.display = 'none'
        this.statusEl.textContent = ''
        this.titleEl.textContent = ''
        this.titleEl.title = ''
        this.controlbarEl.hidden = true
        this.selectionStatusEl.textContent = ''
        this.loopStatusEl.textContent = ''
        this.calibrationStatusEl.textContent = ''
        this.ratingMountEl.style.display = 'none'
        void this.markerOverlay.setTab(null, null, null)
        this.markerToolsEl.style.display = 'none'
        this.setPieces(null)
        this.playBtn.disabled = true
        this.stopBtn.disabled = true
        for (const btn of Object.values(this.speedButtons)) btn.disabled = true
        this.metronomeBtn.disabled = true
        this.updateStaffControls(null)
        this.updateChordControls(null)
      }
    }
    this.renderTabBar()
    this.persistSession()
  }

  async openBytes(bytes: Uint8Array, filename: string, path: string | null): Promise<void> {
    this.beginLoading(filename)
    try {
      if (isPdfFile(filename)) {
        await this.openPdfBytes(bytes, filename, path)
      } else {
        await this.openMsczBytes(bytes, filename, path)
      }
    } catch (e) {
      console.error(`Failed to open ${filename}:`, e)
      this.statusEl.textContent = `Failed to open ${filename}: ${e instanceof Error ? e.message : String(e)}`
    } finally {
      this.endLoading()
    }
  }

  /**
   * Opens a file by path (desktop only), showing the loading overlay from
   * the very start — reading a large file off disk is itself part of the
   * wait. Used by the library view, which switches to this view first so the
   * user watches progress here instead of a library that seems to ignore
   * their click.
   */
  async openPath(path: string): Promise<void> {
    const filename = path.split(/[/\\]/).pop() ?? path
    this.beginLoading(filename)
    try {
      this.setLoadingStep('Reading file…')
      const { readFile } = await import('@tauri-apps/plugin-fs')
      const bytes = await readFile(path)
      await this.openBytes(bytes, filename, path)
    } catch (e) {
      console.error(`Failed to read ${path}:`, e)
      this.statusEl.textContent = `Failed to open ${filename}: ${e instanceof Error ? e.message : String(e)}`
    } finally {
      this.endLoading()
    }
  }

  /** Shows the loading overlay (spinner + `filename` + current step) over the page area. Nestable: stays up until every `beginLoading` has its `endLoading`. */
  private beginLoading(filename: string): void {
    this.loadingCount++
    this.loadingTitleEl.textContent = `Opening ${filename}`
    this.loadingStepEl.textContent = ''
    this.loadingOverlayEl.style.display = 'flex'
  }

  private setLoadingStep(step: string): void {
    this.loadingStepEl.textContent = step
  }

  private endLoading(): void {
    this.loadingCount = Math.max(0, this.loadingCount - 1)
    if (this.loadingCount === 0) this.loadingOverlayEl.style.display = 'none'
  }

  /**
   * Builds the `pageView`/`selectionOverlay` pair for an `.mscz` tab, in
   * either single-page (`PageView`+`SelectionOverlay`) or book/two-page
   * (`BookPageView`, which owns an equivalent pair internally — see its
   * module docs) mode. `getTabState` is a lazy accessor rather than the
   * `MsczTabState` object itself because the callbacks wired up here need to
   * close over it before it exists yet (it's constructed from this method's
   * own return value) — by the time any of these callbacks actually fire,
   * the caller has long since finished constructing the real tab state.
   */
  private createMsczPageDisplay(
    pageContainer: HTMLDivElement,
    bookMode: boolean,
    scrollMode: boolean,
    getTabState: () => MsczTabState,
  ): { pageView: PageDisplay; selectionOverlay: SelectionSource } {
    // Scroll mode already scrolls each page to its own top (`ScrollPageView.showPage`).
    let shownPage: number | null = null
    const onPageChange = (page: number, pages: number): void => {
      const tabState = getTabState()
      const turned = page !== shownPage
      shownPage = page
      if (this.activeHash !== tabState.fileHash) return
      if (turned && !scrollMode) this.scrollPageAreaToStart()
      this.pageIndicatorEl.textContent = `Page ${page + 1} / ${pages}`
      this.prevBtn.disabled = page <= 0
      this.nextBtn.disabled = page >= pages - 1
      this.selectionStatusEl.textContent = ''
    }
    const onZoomChange = (zoom: number): void => {
      const tabState = getTabState()
      if (this.activeHash !== tabState.fileHash) return
      this.setZoomIndicator(zoom)
      this.zoomOutBtn.disabled = zoom <= MIN_ZOOM
      this.zoomInBtn.disabled = zoom >= MAX_ZOOM
    }

    let pageView: PageDisplay
    let selectionOverlay: SelectionSource
    if (scrollMode) {
      const scroll = new ScrollPageView(pageContainer, bookMode, this.pageContainerEl, onPageChange, onZoomChange)
      pageView = scroll
      selectionOverlay = scroll
    } else if (bookMode) {
      const book = new BookPageView(pageContainer, onPageChange, onZoomChange)
      pageView = book
      selectionOverlay = book
    } else {
      const singlePageView = new PageView(
        pageContainer,
        (page, pages, positions) => {
          onPageChange(page, pages)
          if (positions) singleSelectionOverlay.setPage(positions.elements, page)
        },
        onZoomChange,
      )
      const singleSelectionOverlay = new SelectionOverlay(pageContainer)
      pageView = singlePageView
      selectionOverlay = singleSelectionOverlay
    }

    selectionOverlay.onSelect((range) => {
      const tabState = getTabState()
      tabState.anchorElid = range?.startElid ?? null
      this.applyMsczSelection(tabState, range)
    })

    selectionOverlay.onSeek((elid, extend) => {
      const tabState = getTabState()
      // Shift+click selects from the last-clicked measure (or the start of the current selection) to this one.
      const anchor = tabState.anchorElid ?? tabState.selection?.startElid ?? null
      if (extend && anchor !== null) {
        const range = { startElid: Math.min(anchor, elid), endElid: Math.max(anchor, elid) }
        tabState.selectionOverlay.setSelection(range)
        this.applyMsczSelection(tabState, range)
        return
      }
      tabState.anchorElid = elid
      const event = tabState.timeline && this.eventForElidNearHead(tabState.timeline, elid, tabState.headMs)
      if (event) void this.seekActive(tabState, event.time_ms)
    })

    return { pageView, selectionOverlay }
  }

  /** Makes `range` (or nothing) `tab`'s measure selection: arms the loop over it, moves the head to its start and updates the status text. The overlay's own highlight is the caller's business. */
  private applyMsczSelection(tab: MsczTabState, range: MeasureRange | null): void {
    tab.selection = range
    void this.setLoop(range)
    if (range && tab.timeline) {
      const loopRegion = this.loopRegionForSelection(tab.timeline, range, tab.headMs)
      if (loopRegion) void this.seekActive(tab, loopRegion[0])
    }
    if (this.activeHash !== tab.fileHash) return
    this.selectionStatusEl.textContent = range ? this.msczSelectionText(range) : ''
  }

  private msczSelectionText(range: MeasureRange): string {
    return `Selected measures (elid ${range.startElid}-${range.endElid})`
  }

  /**
   * Loads a score into webmscore's engine, ready to render: the whole
   * adapt → (widen) → open → upgrade pipeline, shared by opening a file and by
   * re-laying an open one out. `originalBytes` is never modified. `wide`
   * re-flows the pages onto a landscape page (see `page_layout.rs`).
   *
   * Throws if the engine can't open the file.
   */
  private async loadEngineScore(originalBytes: Uint8Array, format: ScoreFormat, wide: boolean): Promise<LoadedScore> {
    const isMusicXml = format !== 'mscz'

    // Score files from newer MuseScore versions get rewritten into a form the
    // engine understands first (it would otherwise silently drop e.g. every
    // key signature). In-memory only; hashing/pieces still use the original.
    // MusicXML isn't a MuseScore archive, so there's nothing to rewrite — the
    // engine imports it natively, and the re-save below produces a native file.
    let engineBytes: Uint8Array = originalBytes
    if (!isMusicXml) {
      try {
        engineBytes = await adaptScoreForEngine(originalBytes)
      } catch (e) {
        console.error('Failed to adapt score for the engine, loading it as-is:', e)
      }
    }
    // openScore detaches the buffer it's given; the timeline needs a copy of
    // what was loaded.
    let loadedBytes: Uint8Array = engineBytes
    let result: OpenScoreResult = await openScore(engineBytes.slice(), format)
    const firstMetadata: ScoreMetadata = result.metadata

    // Upgrading is purely an in-memory re-save inside webmscore's own engine
    // (to the format version it natively works with) — it never touches the
    // user's original file on disk (upgradeScore's return value is only ever
    // persisted into this app's own cache, keyed by the *original* file's
    // hash). Nothing for the user to decide here, so no confirmation prompt.
    // `loadedBytes` must stay exactly what webmscore ends up holding (the
    // upgraded re-save, if any) — the timeline reads its measure layout from
    // it, so it has to describe the score the positions/MIDI came from.
    //
    // The wide layout always goes through the re-save: the engine ignores the
    // page size stored in files from MuseScore 4.1+ (`fileVersion` 450), but
    // honours it in its own re-save (which is 400) — so the page is widened
    // in the re-saved bytes, never in the original's.
    if (result.needsUpgrade || wide) {
      this.setLoadingStep(
        wide ? 'Re-flowing pages…' : isMusicXml ? 'Importing MusicXML…' : 'Converting from an older MuseScore format…',
      )
      let upgradedBytes = await upgradeScore(result.score)
      result.score.destroy()
      if (wide) {
        try {
          upgradedBytes = await widenScorePages(upgradedBytes)
        } catch (e) {
          console.error('Failed to widen the score layout, loading it as-is:', e)
        }
      }
      loadedBytes = upgradedBytes
      result = await openScore(upgradedBytes.slice())
    }

    return { score: result.score, metadata: result.metadata, title: firstMetadata.title, loadedBytes }
  }

  private async openMsczBytes(bytes: Uint8Array, filename: string, path: string | null): Promise<void> {
    this.setLoadingStep('Loading score…')

    // webmscore's worker-based load() transfers `data.buffer` into the worker
    // (an explicit `Transferable`, see node_modules/webmscore/src/worker-helper.js),
    // which detaches the ArrayBuffer as a side effect, so every load gets its
    // own copy (see `loadEngineScore`). `originalBytes` is kept intact for
    // anything needed later (hashing the original file for markers, reloading
    // the score in another layout).
    const originalBytes = bytes.slice()

    const format = scoreFormatOf(filename, originalBytes) ?? 'mscz'
    const isMusicXml = format !== 'mscz'
    const wideLayout = isTauri() && loadWideLayoutPref()

    let loaded: LoadedScore
    try {
      loaded = await this.loadEngineScore(originalBytes, format, wideLayout)
    } catch (e) {
      this.statusEl.textContent = `Failed to open ${filename}: ${e instanceof Error ? e.message : String(e)}`
      return
    }
    const { score, loadedBytes, title: scoreTitle } = loaded
    const metadata = loaded.metadata
    const title = scoreTitle || filename

    // Hashed from `originalBytes` (captured before openScore() detaches the
    // original buffer), not any upgraded re-save of it — markers/tabs should
    // stay anchored to "this piece" across an MS4 upgrade round-trip, not fork
    // onto a new key.
    let fileHash: string | null = null
    if (isTauri()) {
      try {
        this.setLoadingStep('Checking file…')
        // `contentHash` sniffs a MuseScore version out of the zip, which
        // MusicXML has none of — plain content hashing it is.
        fileHash = isMusicXml ? await hashBytes(originalBytes) : await contentHash(originalBytes, filename)
      } catch (e) {
        console.error('Failed to compute file hash:', e)
        this.statusEl.textContent = `${title} opened, but markers/tabs are unavailable: ${e instanceof Error ? e.message : String(e)}`
      }
    }

    // Reopening a file that's already open as a tab just switches to it,
    // rather than creating a duplicate tab for the same score — still record
    // it as just-opened so its recency bumps in the library view's recent
    // list, exactly as if a fresh tab had been created.
    if (fileHash && this.tabs.has(fileHash)) {
      score.destroy()
      if (path) await this.recordAndNotifyRecentFile(path, fileHash, title)
      await this.switchToTab(fileHash)
      return
    }

    await this.stopAudioForTabSwitch(this.activeTab() ?? undefined)

    const pageContainer = document.createElement('div')
    pageContainer.className = 'page-stage'

    const { pageView, selectionOverlay } = this.createMsczPageDisplay(pageContainer, false, false, () => tabState)

    const tabState: MsczTabState = {
      kind: 'mscz',
      fileHash: fileHash ?? `untracked-${Date.now()}`,
      path,
      title,
      score,
      pageView,
      selectionOverlay,
      pageContainer,
      timeline: null,
      midiBytes: null,
      pieces: [],
      selection: null,
      anchorElid: null,
      staffRoles: [],
      staffMode: 'both',
      chordStreams: [],
      playChords: false,
      speed: 1.0,
      loopRegion: null,
      originalBytes,
      format,
      wideLayout,
      transportState: 'stopped',
      headMs: 0,
      bookMode: false,
      scrollMode: false,
    }

    this.setLoadingStep('Laying out pages…')
    await pageView.setScore(score, metadata.pages)
    this.setLoadingStep('Rendering first page…')
    await pageView.showPage(0)

    if (isTauri() && fileHash) {
      this.setLoadingStep('Preparing playback…')
      const positions = pageView.getPositions() ?? (await getMeasurePositions(score))
      tabState.midiBytes = await getMidi(score)
      this.setLoadingStep('Building playback timeline…')
      const { timeline, staff_roles, chord_streams, chords_default_on } = await importTimeline(
        positions,
        tabState.midiBytes,
        loadedBytes,
      )
      tabState.timeline = timeline
      tabState.staffRoles = staff_roles
      tabState.chordStreams = chord_streams
      tabState.playChords = chords_default_on
      this.setLoadingStep('Finding pieces…')
      try {
        // MusicXML has no `.mscx` of its own: detect from the imported score.
        tabState.pieces = await detectPieces(isMusicXml ? loadedBytes : originalBytes)
      } catch (e) {
        console.error('Failed to detect pieces:', e)
      }

      if (path) {
        await this.recordAndNotifyRecentFile(path, fileHash, title)
      }
    }

    this.setLoadingStep('Loading audio…')
    this.tabs.set(tabState.fileHash, tabState)
    await this.activateTab(tabState)
    this.persistSession()
  }

  /** Records the file in the recent-files list and tells the library view to refresh (it owns the visible recent-files UI now). */
  private async recordAndNotifyRecentFile(path: string, fileHash: string, title: string): Promise<void> {
    try {
      await recordRecentFile(path, fileHash, title)
    } catch (e) {
      console.error('Failed to record recent file:', e)
    }
    this.onFileOpenedCallback?.()
  }

  /** Builds one PDF page-stage div (shrink-wraps to the canvas it'll later contain, plus the theme raster-overlay) — shared by the primary pane and, in book mode, the second `rightPane`. The caller still constructs the `CalibrationOverlay` itself, since that needs to happen after this container is placed in its final spot in the DOM. */
  private createPdfCanvasContainer(): HTMLDivElement {
    const canvasContainer = document.createElement('div')
    // Shrink-wraps exactly to the canvas's own CSS size (a plain block <div>
    // would otherwise stretch to its parent's full width, leaving blank space
    // to the right of the canvas whenever the zoomed canvas is narrower than
    // the available page width) — CalibrationOverlay positions its dots as
    // percentages of `canvasContainer`'s own box (`stage`'s `inset: 0`
    // children), so that box must exactly match the canvas's box or every
    // dot's position silently drifts off-target.
    canvasContainer.style.position = 'relative'
    canvasContainer.style.display = 'inline-block'
    canvasContainer.className = 'page-stage'
    // Theme tint/texture for the PDF canvas (see theme.css's .raster-overlay
    // comment) — a real element kept immediately after the <canvas> so it
    // paints above the page but below CalibrationOverlay's dots/drag-rect/form
    // layers, appended next.
    const rasterOverlay = document.createElement('div')
    rasterOverlay.className = 'raster-overlay'
    canvasContainer.appendChild(rasterOverlay)
    return canvasContainer
  }

  private async openPdfBytes(bytes: Uint8Array, filename: string, path: string | null): Promise<void> {
    this.setLoadingStep('Loading PDF…')

    // pdf.js's getDocument() transfers `data.buffer` into its worker (passed
    // as an explicit Transferable in its internal postMessage call — see
    // node_modules/pdfjs-dist/build/pdf.mjs's GetDocRequest handling), which
    // detaches the original ArrayBuffer as a side effect, exactly like
    // webmscore's worker does for .mscz bytes (see openMsczBytes's comment).
    // Reading `bytes` again afterward (e.g. to hash it) silently throws,
    // which was quietly skipping calibration loading AND recent-files
    // recording for every PDF open — confirmed as the actual cause of PDFs
    // never showing up in Recent Files even via drag-drop (a real `path` was
    // always present; `fileHash` just silently came back null). Keep a real
    // copy before calling loadPdf(), same fix as the .mscz path.
    const originalBytes = bytes.slice()

    let doc: PdfDocument
    try {
      doc = await loadPdf(bytes)
    } catch (e) {
      this.statusEl.textContent = `Failed to open ${filename}: ${e instanceof Error ? e.message : String(e)}`
      return
    }

    const title = filename

    let fileHash: string | null = null
    if (isTauri()) {
      try {
        fileHash = await hashBytes(originalBytes)
      } catch (e) {
        console.error('Failed to compute file hash:', e)
        this.statusEl.textContent = `${title} opened, but calibration is unavailable: ${e instanceof Error ? e.message : String(e)}`
      }
    }

    if (fileHash && this.tabs.has(fileHash)) {
      if (path) await this.recordAndNotifyRecentFile(path, fileHash, title)
      await this.switchToTab(fileHash)
      return
    }

    await this.stopAudioForTabSwitch(this.activeTab() ?? undefined)

    const pageContainer = document.createElement('div')
    pageContainer.style.position = 'relative'
    const canvasContainer = this.createPdfCanvasContainer()
    pageContainer.appendChild(canvasContainer)
    const calibrationOverlay = new CalibrationOverlay(canvasContainer)
    calibrationOverlay.retime(pdfMeasureMs({ bpm: PDF_DEFAULT_BPM, numerator: PDF_DEFAULT_NUMERATOR })) // spacing for scans until the saved tempo loads

    const tabState: PdfTabState = {
      kind: 'pdf',
      fileHash: fileHash ?? `untracked-${Date.now()}`,
      path,
      title,
      doc,
      pageCount: doc.numPages,
      currentPage: 0,
      zoom: 1,
      pageContainer,
      canvasContainer,
      calibrationOverlay,
      extraPanes: [],
      primaryPage: 0,
      bookMode: false,
      scrollMode: false,
      aspects: null,
      scrollRendered: new Map(),
      scrollNear: null,
      scrollTracker: null,
      points: [],
      selectedRange: null,
      anchorIndex: null,
      numerator: PDF_DEFAULT_NUMERATOR,
      bpm: PDF_DEFAULT_BPM,
      speed: 1.0,
      loopRegion: null,
      transportState: 'stopped',
      headMs: 0,
    }

    calibrationOverlay.onSelect((range) => {
      tabState.selectedRange = range
      tabState.anchorIndex = range?.startIndex ?? null
      for (const pane of tabState.extraPanes) pane.calibrationOverlay.setSelection(range)
      void this.setPdfLoop(range)
      if (range) {
        const loopRegion = this.loopRegionForPointRange(calibrationOverlay.getPoints(), range)
        if (loopRegion) void this.seekActive(tabState, loopRegion[0])
      }
      if (this.activeHash !== tabState.fileHash) return
      this.selectionStatusEl.textContent = range
        ? `Selected measures ${range.startIndex}-${range.endIndex}`
        : ''
    })

    calibrationOverlay.onSeek((pointIndex, extend) => this.handlePdfSeek(tabState, calibrationOverlay, pointIndex, extend))

    calibrationOverlay.onChange((points) => {
      tabState.points = points
      if (!tabState.fileHash.startsWith('untracked-')) {
        void saveCalibrationPoints(tabState.fileHash, points).catch((e) =>
          console.error('Failed to save calibration points:', e),
        )
      }
      if (this.activeHash !== tabState.fileHash) return
      this.calibrationStatusEl.textContent = this.measureStatusText(tabState)
      const hasAudio = points.length >= 2
      const isPlaying = !this.stopBtn.disabled
      this.playBtn.disabled = !hasAudio || isPlaying
      for (const btn of Object.values(this.speedButtons)) btn.disabled = !hasAudio
      this.metronomeBtn.disabled = !hasAudio
    })

    let needsAutoScan = false
    if (fileHash) {
      try {
        const [points, tempo] = await Promise.all([listCalibrationPoints(fileHash), getPdfTempo(fileHash)])
        tabState.bpm = tempo.bpm
        tabState.numerator = tempo.beats_per_measure
        tabState.points = points
        calibrationOverlay.setPoints(points)
        // Space the points at this PDF's tempo — also fixes points saved by
        // older versions, which were always one second apart (240 BPM in 4).
        calibrationOverlay.retime(pdfMeasureMs(tabState))
        needsAutoScan = tabState.points.length === 0
      } catch (e) {
        console.error('Failed to load calibration points:', e)
      }

      if (path) {
        await this.recordAndNotifyRecentFile(path, fileHash, title)
      }
    }

    this.setLoadingStep('Rendering first page…')
    await this.showPdfPage(tabState, 0)

    this.tabs.set(tabState.fileHash, tabState)
    await this.activateTab(tabState)

    // Auto-scan only an uncalibrated PDF (fresh open, zero existing points) —
    // never re-scan one the user has already calibrated/corrected, which
    // would silently fight their edits. Runs after activateTab so the page is
    // already visible and the user isn't staring at a blank/unresponsive UI
    // while it works; renders each page to its own offscreen canvas (not
    // tab.canvasContainer) so it doesn't interfere with the user navigating
    // pages while the scan is still running in the background.
    if (needsAutoScan) {
      void this.scanMeasures(tabState)
    }
  }

  /**
   * Finds a PDF's measures: with Audiveris installed (and a file path to
   * hand it — drag-dropped bytes have none), optical music recognition;
   * otherwise, or if recognition fails or finds nothing, the CV barline scan.
   */
  private async scanMeasures(tab: PdfTabState): Promise<void> {
    const setStatus = (text: string): void => {
      if (this.activeHash === tab.fileHash) this.calibrationStatusEl.textContent = text
    }
    const haveOmr = await omrAvailable().catch(() => false)
    if (haveOmr && tab.path) {
      setStatus('Starting Audiveris to recognise measures…')
      try {
        const boxes = await recognisePdfMeasures(tab.fileHash, tab.path, (p) => {
          if (p.kind === 'page') setStatus(`Recognising measures with Audiveris: page ${p.page} / ${p.pages}…`)
        })
        if (!this.tabs.has(tab.fileHash)) return
        if (boxes.length > 0) {
          tab.calibrationOverlay.addPointsFromMeasureBoxes(boxes)
          this.syncRightPanePoints(tab)
          setStatus(`Audiveris found ${boxes.length} measure(s) across ${tab.pageCount} page(s).`)
          return
        }
        console.warn('Audiveris recognised no measures; falling back to the barline scan')
      } catch (e) {
        console.error('Audiveris measure recognition failed; falling back to the barline scan:', e)
      }
      if (!this.tabs.has(tab.fileHash)) return
    }
    await this.autoScanBarlines(tab)
    if (!haveOmr && isTauri()) {
      setStatus(`${this.calibrationStatusEl.textContent} Installing Audiveris makes this more reliable.`)
    }
  }

  private async autoScanBarlines(tab: PdfTabState): Promise<void> {
    const pageResults: { page: number; systems: StaffSystem[]; canvasWidth: number; canvasHeight: number }[] = []
    for (let pageNumber = 0; pageNumber < tab.pageCount; pageNumber++) {
      if (!this.tabs.has(tab.fileHash)) return // tab closed mid-scan
      if (this.activeHash === tab.fileHash) {
        this.calibrationStatusEl.textContent = `Scanning for barlines: page ${pageNumber + 1} / ${tab.pageCount}...`
      }
      try {
        const canvas = await renderPdfPage(tab.doc, pageNumber + 1, PDF_BASE_WIDTH * tab.zoom)
        const pngBytes = await canvasToPngBytes(canvas)
        const systems = await detectBarlines(pngBytes)
        pageResults.push({ page: pageNumber, systems, canvasWidth: canvas.width, canvasHeight: canvas.height })
      } catch (e) {
        console.error(`Failed to scan page ${pageNumber + 1} for barlines:`, e)
      }
    }

    if (!this.tabs.has(tab.fileHash)) return
    tab.calibrationOverlay.addPointsFromBarlinesAcrossPages(pageResults)
    this.syncRightPanePoints(tab)
    if (this.activeHash === tab.fileHash) {
      const count = pageResults.reduce((n, r) => n + r.systems.reduce((m, s) => m + s.barline_xs.length, 0), 0)
      this.calibrationStatusEl.textContent = `Auto-detected ${count} measure(s) across ${tab.pageCount} page(s) — double-check them, the detector isn't always right.`
    }
  }

  /**
   * Single-page mode: shows exactly `pageNumber`. Book mode: aligns
   * `pageNumber` down to its even spread start (0&1, 2&3, ...) — same rule
   * `BookPageView.showPage` uses for `.mscz` — and renders that page into
   * the primary/left pane, `+1` into `rightPane` (left blank past the last
   * page, for an odd-paged document's final spread).
   */
  private async showPdfPage(tab: PdfTabState, pageNumber: number): Promise<void> {
    if (pageNumber < 0 || pageNumber >= tab.pageCount) return
    if (tab.scrollMode) return this.showPdfScrollPage(tab, pageNumber)
    const spreadStart = tab.bookMode ? pageNumber - (pageNumber % 2) : pageNumber

    const turned = tab.primaryPage !== spreadStart
    tab.currentPage = spreadStart
    tab.primaryPage = spreadStart
    await this.renderPdfPane(tab, { canvasContainer: tab.canvasContainer, calibrationOverlay: tab.calibrationOverlay, currentPage: tab.currentPage }, spreadStart, () => tab.currentPage === spreadStart)
    if (tab.currentPage !== spreadStart) return // stale: navigated elsewhere while this render was in flight
    if (turned && this.activeHash === tab.fileHash) this.scrollPageAreaToStart()

    const right = tab.bookMode ? tab.extraPanes[0] : undefined
    if (right) {
      const rightPage = spreadStart + 1
      if (rightPage >= tab.pageCount) {
        right.canvasContainer.querySelector('canvas')?.remove()
        right.currentPage = rightPage
        setStagePage(right.canvasContainer, null)
      } else {
        right.currentPage = rightPage
        await this.renderPdfPane(tab, right, rightPage, () => right.currentPage === rightPage)
      }
    }

    this.updatePdfPageIndicator(tab)
  }

  /** A page turn (manual or playback-driven) starts reading at the new page's top-left, not wherever the previous page was scrolled to. */
  private scrollPageAreaToStart(): void {
    this.pageContainerEl.scrollTop = 0
    this.pageContainerEl.scrollLeft = 0
  }

  private updatePdfPageIndicator(tab: PdfTabState): void {
    if (this.activeHash !== tab.fileHash) return
    const start = tab.currentPage
    const spread = tab.bookMode && !tab.scrollMode
    this.pageIndicatorEl.textContent = spread
      ? `Pages ${start + 1}-${Math.min(start + 2, tab.pageCount)} / ${tab.pageCount}`
      : `Page ${start + 1} / ${tab.pageCount}`
    this.prevBtn.disabled = start <= 0
    this.nextBtn.disabled = start >= tab.pageCount - (spread ? 2 : 1)
  }

  /** Scroll mode's `showPdfPage`: scrolls to the page (its placeholder is already the right size) and makes sure it's rendered. */
  private async showPdfScrollPage(tab: PdfTabState, pageNumber: number): Promise<void> {
    tab.currentPage = pageNumber
    tab.scrollTracker?.setCurrent(pageNumber)
    this.pdfPanes(tab)[pageNumber]?.canvasContainer.scrollIntoView({ block: 'start', inline: 'start' })
    this.updatePdfPageIndicator(tab)
    await this.renderPdfScrollPane(tab, pageNumber)
  }

  /** Renders scroll-mode page `pageNumber` at the tab's current zoom unless it already is. */
  private async renderPdfScrollPane(tab: PdfTabState, pageNumber: number): Promise<void> {
    const pane = this.pdfPanes(tab)[pageNumber]
    if (!pane || !tab.scrollMode) return
    const zoom = tab.zoom
    if (tab.scrollRendered.get(pageNumber) === zoom) return
    tab.scrollRendered.set(pageNumber, zoom)
    try {
      const canvas = await renderPdfPage(tab.doc, pageNumber + 1, PDF_BASE_WIDTH * zoom)
      if (!tab.scrollMode || tab.scrollRendered.get(pageNumber) !== zoom) return // mode or zoom changed mid-render
      pane.canvasContainer.querySelector('canvas')?.remove()
      pane.canvasContainer.insertBefore(canvas, pane.canvasContainer.firstChild)
    } catch (e) {
      tab.scrollRendered.delete(pageNumber)
      console.error(`Failed to render page ${pageNumber + 1}:`, e)
    }
  }

  /** Sizes every scroll-mode pane to its page's footprint at the current zoom, so unrendered pages reserve the right room. */
  private sizePdfScrollPanes(tab: PdfTabState): void {
    const width = PDF_BASE_WIDTH * tab.zoom
    this.pdfPanes(tab).forEach((pane, i) => {
      const aspect = tab.aspects?.[i] ?? tab.aspects?.[0] ?? 0.77
      pane.canvasContainer.style.width = `${width}px`
      pane.canvasContainer.style.height = `${width / aspect}px`
    })
  }

  /** Zoom change in scroll mode: resize all placeholders, keep the reading position, and re-render whatever is near the viewport. */
  private relayoutPdfScroll(tab: PdfTabState): void {
    preserveScrollRatio(this.pageContainerEl, () => this.sizePdfScrollPanes(tab))
    this.observePdfScroll(tab)
  }

  /** (Re)starts the near-viewport render observer and current-page tracker over scroll mode's panes. */
  private observePdfScroll(tab: PdfTabState): void {
    tab.scrollNear?.disconnect()
    tab.scrollTracker?.disconnect()
    tab.scrollNear = new NearViewportObserver(this.pageContainerEl, (i) => void this.renderPdfScrollPane(tab, i))
    tab.scrollTracker = new CurrentPageTracker(this.pageContainerEl, (i) => {
      tab.currentPage = i
      this.updatePdfPageIndicator(tab)
    })
    tab.scrollTracker.setCurrent(tab.currentPage)
    this.pdfPanes(tab).forEach((pane, i) => {
      tab.scrollNear!.observe(pane.canvasContainer, i)
      tab.scrollTracker!.observe(pane.canvasContainer, i)
    })
  }

  /** Renders `pageNumber` into one pane (left or right), guarded by `stillCurrent` against a stale response landing after the user navigated elsewhere while this render was in flight — same race `showPdfPage` itself already guarded against before book mode gave it two panes to manage instead of one. */
  private async renderPdfPane(tab: PdfTabState, pane: PdfPane, pageNumber: number, stillCurrent: () => boolean): Promise<void> {
    const canvas = await renderPdfPage(tab.doc, pageNumber + 1, PDF_BASE_WIDTH * tab.zoom)
    if (!stillCurrent()) return
    // Remove only the old <canvas>, not canvasContainer's whole subtree —
    // CalibrationOverlay's own layers (dots/drag-rect) are also mounted
    // inside canvasContainer (so they stay sized/positioned exactly to the
    // canvas, see that constructor call's comment), and innerHTML = '' would
    // silently detach them from the DOM on every page change/zoom, leaving
    // `render()` drawing into disconnected nodes nothing ever displays.
    pane.canvasContainer.querySelector('canvas')?.remove()
    pane.canvasContainer.insertBefore(canvas, pane.canvasContainer.firstChild)
    pane.calibrationOverlay.setPage(pageNumber)
    setStagePage(pane.canvasContainer, pageNumber)
  }

  /** Updates the Play button's icon/title and both buttons' disabled state to match `state` — called every time a tab's transportState changes, including on tab (re)activation. */
  private renderTransportButtons(state: TransportState, hasAudio: boolean): void {
    this.playBtn.disabled = !hasAudio
    this.playBtn.innerHTML = state === 'playing' ? icon('pause', 26) : icon('play', 26)
    const label = state === 'playing' ? 'Pause' : state === 'paused' ? 'Resume' : 'Play'
    this.playBtn.title = `${label} (Space)`
    this.playBtn.setAttribute('aria-label', label)
    this.stopBtn.disabled = !hasAudio || state === 'stopped'
  }

  /** Moves the always-visible head marker to `headMs` for the active `.mscz` tab, by finding the timeline event whose window contains it (same "last event at or before this time" rule Cursor's own poll lookup uses) — also flips to that event's page if needed, since the marker only makes sense on the currently-displayed page. */
  private updateMsczHeadMarker(tab: MsczTabState): void {
    if (!tab.timeline || tab.timeline.events.length === 0) return
    let event = tab.timeline.events[0]
    for (const e of tab.timeline.events) {
      if (e.time_ms > tab.headMs) break
      event = e
    }
    if (!tab.pageView.stageFor(event.page)) void tab.pageView.showPage(event.page)
    if (this.activeHash !== tab.fileHash) return
    this.mountOverlaysOnPage(tab, event.page)
    const { width, height } = this.pageSize(tab, event.page)
    this.headMarker.setPosition((event.bbox.x / width) * 100, (event.bbox.y / height) * 100)
  }

  /** Same idea as updateMsczHeadMarker, but over calibration points — nearest point at or before `headMs`. */
  private updatePdfHeadMarker(tab: PdfTabState): void {
    const points = tab.calibrationOverlay.getPoints()
    if (points.length === 0) return
    let point = points[0]
    for (const p of points) {
      if (p.time_ms > tab.headMs) break
      point = p
    }
    if (!this.pdfPaneFor(tab, point.page)) void this.showPdfPage(tab, point.page)
    if (this.activeHash !== tab.fileHash) return
    const pane = this.pdfPaneFor(tab, point.page)
    if (pane) pane.canvasContainer.appendChild(this.headMarker.el)
    // point.x/y are already a 0-1 fraction of the page — no canvas-size division needed.
    this.headMarker.setPosition(point.x * 100, point.y * 100)
  }

  private updateHeadMarker(tab: TabState): void {
    if (tab.kind === 'mscz') this.updateMsczHeadMarker(tab)
    else this.updatePdfHeadMarker(tab)
  }

  /** Moves `tab`'s playback head to `targetMs` and updates the marker immediately — safe in any transport state (seeking while stopped/paused just repositions the marker; seeking while playing also repositions the live audio engine via seekMidi). Clears the active loop if `targetMs` falls outside it, per "an explicit seek always wins over a standing loop." */
  private async seekActive(tab: TabState, targetMs: number): Promise<void> {
    tab.headMs = targetMs
    const [loopStart, loopEnd] = tab.loopRegion ?? [null, null]
    if (loopStart !== null && loopEnd !== null && (targetMs < loopStart || targetMs > loopEnd)) {
      await this.clearSelection(tab)
    }
    if (this.activeHash === tab.fileHash) await seekMidi(targetMs)
    this.updateHeadMarker(tab)
    this.persistSession()
  }

  /** Clears `tab`'s measure selection — its highlight on every pane, the status text, and the loop it armed. */
  private async clearSelection(tab: TabState): Promise<void> {
    if (tab.kind === 'mscz') {
      tab.selection = null
      tab.selectionOverlay.setSelection(null)
    } else {
      tab.selectedRange = null
      tab.calibrationOverlay.setSelection(null)
      for (const pane of tab.extraPanes) pane.calibrationOverlay.setSelection(null)
    }
    if (this.activeHash !== tab.fileHash) return
    this.selectionStatusEl.textContent = ''
    if (tab.kind === 'mscz') await this.setLoop(null)
    else await this.setPdfLoop(null)
  }

  /**
   * Start time of the piece playing at `positionMs` (the latest piece
   * boundary at or before the measure playing then, matched in the same
   * unrolled pass, so a repeat inside the piece doesn't confuse it). A
   * single-piece file has its only boundary at measure 0, i.e. time 0.
   */
  private pieceStartMs(tab: MsczTabState, positionMs: number): number {
    const events = tab.timeline?.events
    if (!events || events.length === 0) return 0
    let current = 0
    while (current + 1 < events.length && events[current + 1].time_ms <= positionMs) current++
    const elid = events[current].source_elid
    const pieceStartElid = tab.pieces.reduce((best, p) => (p.start_measure_index <= elid ? Math.max(best, p.start_measure_index) : best), 0)
    for (let i = current; i >= 0; i--) {
      if (events[i].source_elid === pieceStartElid) return events[i].time_ms
    }
    return 0
  }

  /**
   * A printed measure can play several times (repeats, D.S./D.C.); clicking
   * it seeks to the pass nearest the current head rather than always the
   * first one, so clicking inside a repeated section you're already in
   * doesn't jump back a whole pass.
   */
  private eventForElidNearHead(timeline: Timeline, elid: number, headMs: number): TimelineEvent | null {
    let best: TimelineEvent | null = null
    for (const e of timeline.events) {
      if (e.source_elid !== elid) continue
      if (!best || Math.abs(e.time_ms - headMs) < Math.abs(best.time_ms - headMs)) best = e
    }
    return best
  }

  private async playActive(): Promise<void> {
    const active = this.activeTab()
    if (!active || active.transportState === 'playing') return

    if (active.transportState === 'paused') {
      await resumeMidi()
      active.transportState = 'playing'
      if (active.kind === 'mscz') this.msczCursor.start()
      else this.pdfCursor.start()
      this.renderTransportButtons('playing', true)
      return
    }

    if (active.kind === 'pdf') {
      await this.loadPdfTabTempoMap(active)
      this.pdfCursor.setItems(active.calibrationOverlay.getPoints())
    }
    await playMidi(false)
    await setPlaybackSpeed(active.speed)
    await setLoopRegion(active.loopRegion)
    // play() (Rust) always resets to position 0 — follow up with a seek so
    // playback actually starts from wherever the head marker currently sits
    // (e.g. after a prior seek/selection while stopped), not always the
    // piece's absolute start.
    if (active.headMs > 0) await seekMidi(active.headMs)
    active.transportState = 'playing'
    if (active.kind === 'mscz') this.msczCursor.start()
    else this.pdfCursor.start()
    this.renderTransportButtons('playing', true)
  }

  private async pauseActive(): Promise<void> {
    const active = this.activeTab()
    if (!active || active.transportState !== 'playing') return
    await pauseMidi()
    this.msczCursor.stop()
    this.pdfCursor.stop()
    active.transportState = 'paused'
    this.renderTransportButtons('paused', true)
  }

  private async stopActive(): Promise<void> {
    const active = this.activeTab()
    if (!active || active.transportState === 'stopped') return
    // headMs only moves on explicit seeks, not while audio plays — ask the
    // engine where playback actually got to, to know which piece we're in.
    let positionMs = active.headMs
    try {
      positionMs = (await getPlaybackPosition()) * 1000
    } catch (e) {
      console.error('Failed to read playback position:', e)
    }
    await stopMidi()
    this.msczCursor.stop()
    this.pdfCursor.stop()
    // The "currently playing" highlight only means anything while playing
    // (or paused mid-measure) — the head marker alone shows where play resumes.
    this.cursorBoxEl.style.display = 'none'
    if (active.kind === 'pdf') {
      active.calibrationOverlay.setPlayingIndex(null)
      for (const pane of active.extraPanes) pane.calibrationOverlay.setPlayingIndex(null)
    }
    active.transportState = 'stopped'
    // Head resets to the active loop's start if one is set (loop stays
    // armed across Stop, see setLoop/setPdfLoop), else to the start of the
    // piece being played — never all the way back to the top of a
    // multi-piece file.
    active.headMs = active.loopRegion?.[0] ?? (active.kind === 'mscz' ? this.pieceStartMs(active, positionMs) : 0)
    this.updateHeadMarker(active)
    this.renderTransportButtons('stopped', true)
    this.persistSession()
  }

  private togglePlayPause(): void {
    const active = this.activeTab()
    if (!active) return
    if (active.transportState === 'playing') void this.pauseActive()
    else void this.playActive()
  }

  private setMetronomeOn(on: boolean): void {
    this.metronomeOn = on
    this.metronomeBtn.classList.toggle('active', on)
    this.metronomeBtn.setAttribute('aria-pressed', String(on))
    this.metronomeBtn.title = on ? 'Metronome on (M)' : 'Metronome off (M)'
    void setMetronomeEnabled(on)
  }

  private toggleZenMode(): void {
    this.root.classList.toggle('zen-mode')
  }

  /**
   * Switches the active tab's page display between single page, two-page
   * "book" spread, vertical scroll (all pages in one strip) and — scroll +
   * book — a horizontal strip, preserving the current page and zoom.
   *
   * `.mscz`: a full tear-down/rebuild of `pageView`/`selectionOverlay` — each
   * display owns its own DOM subtree, so swapping cleanly means destroying
   * the old one and constructing the new one, as opening a new tab does.
   *
   * PDF: the primary pane is reused; `extraPanes` is rebuilt (the book
   * spread's right page, or every other page in scroll mode).
   */
  private async setDisplayModeForActiveTab(change: { book?: boolean; scroll?: boolean }): Promise<void> {
    const active = this.activeTab()
    if (!active) return
    if (change.book && active.kind === 'mscz' && active.wideLayout) return
    const book = change.book ?? active.bookMode
    const scroll = change.scroll ?? active.scrollMode
    if (active.kind === 'mscz') await this.setMsczDisplayMode(active, book, scroll)
    else await this.setPdfDisplayMode(active, book, scroll)
    setPressed(this.bookModeBtn, book)
    setPressed(this.scrollModeBtn, scroll)
  }

  private async setMsczDisplayMode(active: MsczTabState, book: boolean, scroll: boolean): Promise<void> {
    await this.rebuildMsczDisplay(active, book, scroll, {
      pageCount: active.pageView.pages,
      page: active.pageView.page,
      zoom: active.pageView.getZoom(),
    })
  }

  /**
   * Tears down and rebuilds `active`'s page display around `active.score`
   * (mode change, or a new score after a re-layout), then restores `restore`:
   * the page count, which page to show, and a zoom — `'fit-width'` fills the
   * page area's width instead of a fixed zoom.
   */
  private async rebuildMsczDisplay(
    active: MsczTabState,
    book: boolean,
    scroll: boolean,
    restore: { pageCount: number; page: number; zoom: number | 'fit-width' },
  ): Promise<void> {
    active.selectionOverlay.destroy()
    active.pageContainer.innerHTML = ''
    active.pageContainer.className = scroll ? '' : book ? 'page-stage book-spread' : 'page-stage'

    const { pageView, selectionOverlay } = this.createMsczPageDisplay(active.pageContainer, book, scroll, () => active)
    active.pageView = pageView
    active.selectionOverlay = selectionOverlay
    active.bookMode = book
    active.scrollMode = scroll

    this.cursorBoxEl.style.display = 'none'

    await pageView.setScore(active.score, restore.pageCount)
    // setScore resets to page 0 / zoom 1 internally (see PageView.setScore) —
    // restore what the user actually had showing before the rebuild.
    // Zoom first: in scroll mode it sets the page footprints showPage scrolls to.
    if (restore.zoom === 'fit-width') {
      // A fit needs a rendered page to know its proportions, and a scroll
      // strip needs the final zoom before it can scroll to the page.
      await pageView.showPage(restore.page)
      pageView.setZoomToWidth(this.pageAreaAvailableSize().width)
    } else {
      pageView.setZoom(restore.zoom)
    }
    await pageView.showPage(restore.page)
    this.mountOverlaysOnPage(active, pageView.page)
  }

  /** Book mode (two pages side by side) makes no sense on a wide page, so its button is greyed out for a wide tab. */
  private updateBookModeAvailability(tab: TabState): void {
    const wide = tab.kind === 'mscz' && tab.wideLayout
    this.bookModeBtn.disabled = wide
    setPressed(this.bookModeBtn, tab.bookMode)
    this.bookModeBtn.title = wide
      ? 'Book mode is unavailable in the wide layout'
      : 'Book mode: show two pages side by side'
  }

  /**
   * Switches the active `.mscz` tab between its own page and the wide layout
   * (many measures per line, see `page_layout.rs`), and remembers the choice
   * for scores opened afterwards.
   *
   * The engine can't re-flow a loaded score, so the score is reloaded from its
   * original bytes and everything that depends on where things sit on the page
   * is rebuilt — the timeline's cursor positions, the measure overlay, markers
   * (each layout has its own). What doesn't depend on layout survives: playback
   * position, the measure selection and loop (measure ids), speed, staff mode.
   * Playback is stopped, as on a tab switch.
   */
  private async setWideLayoutForActiveTab(wide: boolean): Promise<void> {
    const tab = this.activeTab()
    if (!tab || tab.kind !== 'mscz' || tab.wideLayout === wide || this.layoutChanging) return
    this.layoutChanging = true
    this.beginLoading(tab.title)
    try {
      this.setLoadingStep('Re-flowing pages…')
      await this.stopAudioForTabSwitch(tab)
      let loaded: LoadedScore
      try {
        loaded = await this.loadEngineScore(tab.originalBytes, tab.format, wide)
      } catch (e) {
        this.statusEl.textContent = `Couldn't change the layout: ${e instanceof Error ? e.message : String(e)}`
        return
      }

      // Everything fallible happens before the tab is touched, so a failure leaves it as it was.
      let timeline = tab.timeline
      if (timeline && tab.midiBytes) {
        try {
          const positions = await getMeasurePositions(loaded.score)
          timeline = (await importTimeline(positions, tab.midiBytes, loaded.loadedBytes)).timeline
        } catch (e) {
          loaded.score.destroy()
          this.statusEl.textContent = `Couldn't change the layout: ${e instanceof Error ? e.message : String(e)}`
          return
        }
      }

      const previous = tab.score
      tab.score = loaded.score
      tab.timeline = timeline
      tab.wideLayout = wide
      saveWideLayoutPref(wide)
      setPressed(this.wideLayoutBtn, wide)
      this.updateBookModeAvailability(tab)

      // Book mode is meaningless on a wide page, so entering wide leaves it.
      await this.rebuildMsczDisplay(tab, wide ? false : tab.bookMode, tab.scrollMode, {
        pageCount: loaded.metadata.pages,
        page: 0,
        zoom: wide ? 'fit-width' : 1,
      })
      previous.destroy()
      if (tab.selection) tab.selectionOverlay.setSelection(tab.selection)
      // Back to where the head is, which also flips to that measure's page in the new layout.
      await this.activateTab(tab)
    } finally {
      this.endLoading()
      this.layoutChanging = false
    }
  }

  /** Removes every extra pane (and scroll observers/sizing), leaving just the primary pane, unstyled for any mode. */
  private teardownPdfExtras(tab: PdfTabState): void {
    tab.scrollNear?.disconnect()
    tab.scrollTracker?.disconnect()
    tab.scrollNear = null
    tab.scrollTracker = null
    tab.scrollRendered.clear()
    for (const pane of tab.extraPanes) {
      pane.calibrationOverlay.destroy()
      pane.canvasContainer.remove()
    }
    tab.extraPanes = []
    tab.canvasContainer.classList.remove('book-page', 'scroll-page')
    tab.canvasContainer.style.width = ''
    tab.canvasContainer.style.height = ''
  }

  private async ensurePdfAspects(tab: PdfTabState): Promise<number[]> {
    if (tab.aspects) return tab.aspects
    const aspects: number[] = []
    for (let i = 1; i <= tab.pageCount; i++) {
      const vp = (await tab.doc.getPage(i)).getViewport({ scale: 1 })
      aspects.push(vp.width / vp.height)
    }
    tab.aspects = aspects
    return aspects
  }

  private async setPdfDisplayMode(active: PdfTabState, book: boolean, scroll: boolean): Promise<void> {
    const currentPage = active.currentPage
    this.teardownPdfExtras(active)
    active.bookMode = book
    active.scrollMode = scroll
    active.pageContainer.classList.remove('scroll-spread', 'scroll-vertical', 'scroll-horizontal')
    active.pageContainer.classList.toggle('book-spread', book && !scroll)
    this.headMarker.el.remove()

    if (scroll) {
      await this.ensurePdfAspects(active)
      active.pageContainer.classList.add('scroll-spread', book ? 'scroll-horizontal' : 'scroll-vertical')
      active.canvasContainer.classList.add('scroll-page')
      active.primaryPage = 0
      active.calibrationOverlay.setPage(0)
      setStagePage(active.canvasContainer, 0)
      active.canvasContainer.querySelector('canvas')?.remove()
      for (let i = 1; i < active.pageCount; i++) {
        const container = this.createPdfCanvasContainer()
        container.classList.add('scroll-page')
        active.pageContainer.appendChild(container)
        const overlay = new CalibrationOverlay(container)
        overlay.setPoints(active.points)
        overlay.setPage(i)
        this.wirePdfPaneInteractions(active, overlay)
        setStagePage(container, i)
        active.extraPanes.push({ canvasContainer: container, calibrationOverlay: overlay, currentPage: i })
      }
      active.currentPage = Math.min(currentPage, active.pageCount - 1)
      this.sizePdfScrollPanes(active)
      this.observePdfScroll(active)
      await this.showPdfScrollPage(active, active.currentPage)
      return
    }

    if (book) {
      active.canvasContainer.classList.add('book-page')
      const rightCanvasContainer = this.createPdfCanvasContainer()
      rightCanvasContainer.classList.add('book-page', 'book-page-right')
      active.pageContainer.appendChild(rightCanvasContainer)
      const rightCalibrationOverlay = new CalibrationOverlay(rightCanvasContainer)
      rightCalibrationOverlay.setPoints(active.points)
      this.wirePdfPaneInteractions(active, rightCalibrationOverlay)
      active.extraPanes = [{ canvasContainer: rightCanvasContainer, calibrationOverlay: rightCalibrationOverlay, currentPage: currentPage + 1 }]
    }
    await this.showPdfPage(active, currentPage)
  }

  /** Wires a `CalibrationOverlay` (the right pane's — the primary/left one is already wired at tab construction) into the same selection/seek handling every pane shares, minus persistence (the primary pane alone owns `onChange` -> `saveCalibrationPoints`, since both panes always show the same underlying point list rather than independent copies — see `PdfTabState.rightPane`'s docs). */
  private wirePdfPaneInteractions(tab: PdfTabState, overlay: CalibrationOverlay): void {
    overlay.onSelect((range) => {
      tab.selectedRange = range
      tab.anchorIndex = range?.startIndex ?? null
      tab.calibrationOverlay.setSelection(range)
      void this.setPdfLoop(range)
      if (range) {
        const loopRegion = this.loopRegionForPointRange(overlay.getPoints(), range)
        if (loopRegion) void this.seekActive(tab, loopRegion[0])
      }
      if (this.activeHash !== tab.fileHash) return
      this.selectionStatusEl.textContent = range ? `Selected measures ${range.startIndex}-${range.endIndex}` : ''
    })
    overlay.onSeek((pointIndex, extend) => this.handlePdfSeek(tab, overlay, pointIndex, extend))
  }

  /** A click on measure `pointIndex`: seeks there, or with shift selects (and loops) everything from the last-clicked measure (or the start of the current selection) to it. */
  private handlePdfSeek(tab: PdfTabState, overlay: CalibrationOverlay, pointIndex: number, extend: boolean): void {
    const anchor = tab.anchorIndex ?? tab.selectedRange?.startIndex ?? null
    if (extend && anchor !== null) {
      const range = { startIndex: Math.min(anchor, pointIndex), endIndex: Math.max(anchor, pointIndex) }
      tab.selectedRange = range
      tab.calibrationOverlay.setSelection(range)
      for (const pane of tab.extraPanes) pane.calibrationOverlay.setSelection(range)
      void this.setPdfLoop(range)
      const loopRegion = this.loopRegionForPointRange(overlay.getPoints(), range)
      if (loopRegion) void this.seekActive(tab, loopRegion[0])
      if (this.activeHash === tab.fileHash) this.selectionStatusEl.textContent = `Selected measures ${range.startIndex}-${range.endIndex}`
      return
    }
    tab.anchorIndex = pointIndex
    const point = overlay.getPoints()[pointIndex]
    if (point) void this.seekActive(tab, point.time_ms)
  }

  /** Re-pushes the primary pane's point list into `rightPane`'s independent `CalibrationOverlay` instance — call after any mutation (`addPointsFromBarlines*`, `clearAllPoints`) made through the primary pane, so book mode's second pane doesn't silently go stale relative to it. No-op outside book mode. */
  private syncRightPanePoints(tab: PdfTabState): void {
    for (const pane of tab.extraPanes) pane.calibrationOverlay.setPoints(tab.calibrationOverlay.getPoints())
  }

  /** Picks up `tool`, or puts it down if it's already the active one. */
  private toggleMarkerTool(tool: MarkerTool): void {
    this.markerOverlay.setTool(this.markerOverlay.activeTool === tool ? null : tool)
  }

  private renderMarkerToolButtons(tool: MarkerTool | null): void {
    setPressed(this.textToolBtn, tool === 'text')
    setPressed(this.fingeringToolBtn, tool === 'fingering')
  }

  /**
   * Tab-kind-specific placement for `MarkerOverlay`. `.mscz`: a text marker
   * snaps to the top-left of the measure clicked on (or nearest to the
   * click — clicking just above a staff is the natural "write it above the
   * measure" gesture, and that's outside the measure's own box), so it sits
   * above that measure. PDF tabs have no measure boxes, only barline points,
   * so text goes exactly where it was clicked. Fingering always goes exactly
   * where it was clicked.
   */
  private markerHostFor(tab: TabState): MarkerHost {
    if (tab.kind === 'mscz') {
      return {
        placementFor: (kind, click) => {
          if (kind !== 'text') return click
          const elements = tab.pageView.getPositions()?.elements.filter((e) => e.page === click.page) ?? []
          if (elements.length === 0) return click
          const { width, height } = this.pageSize(tab, click.page)
          const px = click.x * width
          const py = click.y * height
          const verticalGap = (e: (typeof elements)[number]): number => Math.max(0, e.y - py, py - (e.y + e.sy))
          const inColumn = elements.filter((e) => px >= e.x && px <= e.x + e.sx)
          const candidates = inColumn.length > 0 ? inColumn : elements
          const nearest = candidates.reduce((best, e) => (verticalGap(e) < verticalGap(best) ? e : best))
          return { page: click.page, x: nearest.x / width, y: nearest.y / height }
        },
        resolveLegacy: (measureIndex) => {
          const event = tab.timeline?.events.find((e) => e.measure_index === measureIndex)
          if (!event) return null
          const { width, height } = this.pageSize(tab, event.page)
          return { page: event.page, x: event.bbox.x / width, y: event.bbox.y / height }
        },
      }
    }
    return {
      placementFor: (_kind, click) => click,
      resolveLegacy: (measureIndex) => {
        const point = tab.calibrationOverlay.getPoints().find((p) => p.measure === measureIndex)
        return point ? { page: point.page, x: point.x, y: point.y } : null
      },
    }
  }

  /** Toolbar "go to measure" input — 1-based like the number a musician would actually call out ("measure 24"), converted to this app's internal 0-based `measure_index` before jumping. */
  private goToMeasureFromInput(): void {
    const raw = Number(this.gotoMeasureInput.value)
    if (!Number.isFinite(raw) || raw < 1) return
    this.jumpToMeasure(Math.floor(raw) - 1)
  }

  private goToPrevPage(): void {
    const active = this.activeTab()
    if (!active) return
    if (active.kind === 'mscz') {
      void active.pageView.prev()
    } else {
      const step = active.bookMode && !active.scrollMode ? 2 : 1
      void this.showPdfPage(active, active.currentPage - step)
    }
  }

  private goToNextPage(): void {
    const active = this.activeTab()
    if (!active) return
    if (active.kind === 'mscz') {
      void active.pageView.next()
    } else {
      const step = active.bookMode && !active.scrollMode ? 2 : 1
      void this.showPdfPage(active, active.currentPage + step)
    }
  }
}

/** Records which page a PDF page-stage shows (`null`: none) and announces it — the PDF-side twin of what `PageView.setContent` does for `.mscz` stages. */
function setStagePage(stage: HTMLElement, page: number | null): void {
  if (page === null) delete stage.dataset.page
  else stage.dataset.page = String(page)
  stage.dispatchEvent(new CustomEvent(PAGE_RENDERED_EVENT, { bubbles: true }))
}

const METRONOME_VOLUME_KEY = 'lyrica.metronomeVolume'
const DEFAULT_METRONOME_VOLUME = 0.8

/** Last-used metronome volume (0-1) — a per-machine convenience, so browser storage is enough; falls back to the default when storage is unavailable. */
function loadMetronomeVolume(): number {
  try {
    const stored = Number(localStorage.getItem(METRONOME_VOLUME_KEY))
    if (localStorage.getItem(METRONOME_VOLUME_KEY) !== null && Number.isFinite(stored)) return Math.min(1, Math.max(0, stored))
  } catch {
    // storage unavailable — default stands
  }
  return DEFAULT_METRONOME_VOLUME
}

function saveMetronomeVolume(volume: number): void {
  try {
    localStorage.setItem(METRONOME_VOLUME_KEY, String(volume))
  } catch {
    // storage unavailable — the setting just won't persist
  }
}

function isPdfFile(name: string): boolean {
  return /\.pdf$/i.test(name)
}

function isOpenableFile(name: string): boolean {
  return /\.(mscz|mscx|musicxml|mxl|xml|pdf)$/i.test(name)
}
