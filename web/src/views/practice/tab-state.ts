import type { WebMscore, Positions, ScoreFormat } from '../../score-engine'
import type { PdfDocument } from '../../pdf-engine'
import type { MeasureRange } from '../../render/SelectionOverlay'
import type { NearViewportObserver, CurrentPageTracker } from '../../render/scroll-utils'
import type { CalibrationOverlay, PointRange } from '../CalibrationOverlay'
import type { CalibrationPoint, MidiStream, Piece, StaffRole, Timeline } from '../../types'
import type { StaffMode } from './timing'

/** stopped: head at rest, no audio engine activity. playing: Cursor is polling. paused: frozen mid-playback, resumable from exactly this position. */
export type TransportState = 'stopped' | 'playing' | 'paused'

/** "Page display" mode: a single rendered page (today's default), or a two-page "book" spread (`BookPageView`). Both expose this exact shape — see `BookPageView`'s module docs for why that's the chosen integration point rather than threading a mode flag through every call site. */
export interface PageDisplay {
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
export interface SelectionSource {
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
export interface MsczTabState {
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
export interface PdfPane {
  canvasContainer: HTMLDivElement
  calibrationOverlay: CalibrationOverlay
  currentPage: number
}

export interface PdfTabState {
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

export type TabState = MsczTabState | PdfTabState

/** Until a PDF's saved tempo loads (or with no desktop backend): 100 BPM in 4 — a PDF has no tempo or time signature the app can read, so the user sets both. */
export const PDF_DEFAULT_NUMERATOR = 4
export const PDF_DEFAULT_BPM = 100

/**
 * A tab whose file couldn't be hashed (no desktop backend, or hashing
 * failed) is keyed by a made-up id instead — enough to tell tabs apart, but
 * nothing (markers, rating, pin, measures) can be stored under it.
 */
const UNTRACKED_PREFIX = 'untracked-'
let untrackedCount = 0
export const untrackedKey = (): string => `${UNTRACKED_PREFIX}${++untrackedCount}`
export const isTracked = (tab: { fileHash: string }): boolean => !tab.fileHash.startsWith(UNTRACKED_PREFIX)

/** Start time of each measure the head can sit on: the timeline's (unrolled) events, or a PDF's measure points. */
export function measureTimes(tab: TabState): number[] {
  return tab.kind === 'mscz' ? (tab.timeline?.events ?? []).map((e) => e.time_ms) : tab.calibrationOverlay.getPoints().map((p) => p.time_ms)
}
