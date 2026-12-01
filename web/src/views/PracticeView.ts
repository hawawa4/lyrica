import { openScore, upgradeScore, scoreFormatOf, getMeasurePositions, getMidi, type OpenScoreResult, type ScoreFormat, type ScoreMetadata, type WebMscore } from '../score-engine'
import { loadPdf, renderPdfPage, canvasToPngBytes, type PdfDocument } from '../pdf-engine'
import { PageView, ZOOM_STEP, MIN_ZOOM, MAX_ZOOM, PAGE_RENDERED_EVENT } from '../render/PageView'
import { SelectionOverlay, type MeasureRange } from '../render/SelectionOverlay'
import { BookPageView } from '../render/BookPageView'
import { ScrollPageView } from '../render/ScrollPageView'
import type { PointRange } from './CalibrationOverlay'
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
import type { CalibrationPoint, KnowledgeLevel, Piece, StaffSystem, TimelineEvent } from '../types'
import { saveSession, type Session } from '../session'
import { loadWideLayoutPref, saveWideLayoutPref, loadMetronomeVolume, saveMetronomeVolume, loadMeasureMarkersVisible, saveMeasureMarkersVisible } from '../prefs'
import { initTheme, applyTheme, THEME_LABELS, THEME_ICONS, type Theme } from '../theme'
import { icon } from '../icons'
import { setPressed, isTextEntry } from '../dom'
import { errorMessage, baseName, indexAtOrBefore } from '../util'
import {
  type TransportState,
  type PageDisplay,
  type SelectionSource,
  type MsczTabState,
  type PdfTabState,
  type TabState,
  PDF_DEFAULT_BPM,
  PDF_DEFAULT_NUMERATOR,
  untrackedKey,
  isTracked,
  measureTimes,
  displayMode,
} from './practice/tab-state'
import { PdfPageDisplay, PDF_BASE_WIDTH, PDF_MAX_ZOOM, PDF_MIN_ZOOM, PDF_ZOOM_STEP } from './practice/PdfPageDisplay'
import {
  type StaffMode,
  enabledTracksFor,
  loopRegionForElidRange,
  loopRegionForPointRange,
  eventForElidNearHead,
  pieceStartMs,
  pdfMeasureMs,
  remapPointTime,
} from './practice/timing'

/** What `loadEngineScore` produces. */
interface LoadedScore {
  score: WebMscore
  metadata: ScoreMetadata
  /** The title as the file itself reported it (empty when it has none). */
  title: string
  /** Exactly the `.mscz` webmscore holds — the timeline's measure layout is read from it. */
  loadedBytes: Uint8Array
}

const STAFF_MODES: { mode: StaffMode; label: string; title: string }[] = [
  { mode: 'both', label: 'Both', title: 'Play both staves' },
  { mode: 'upper', label: 'Upper', title: 'Play only the upper staff (right hand) — the lower one is silent' },
  { mode: 'lower', label: 'Lower', title: 'Play only the lower staff (left hand) — the upper one is silent' },
]

/** Status-chip text for a selection of 0-based measures `first`..`last`, numbered from 1 like the printed score. */
function measureRangeText(first: number, last: number): string {
  return first === last ? `Measure ${first + 1}` : `Measures ${first + 1}–${last + 1}`
}

const LOOP_STATUS = 'Looping the selection'

function measureCountText(tab: PdfTabState): string {
  return `${tab.pageView.points.length} measure(s) detected.`
}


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
      const target = active.pageView.points[itemIndex]
      if (!target) return
      if (!active.pageView.stageFor(target.page)) void active.pageView.showPage(target.page)
      active.pageView.setPlayingIndex(target.page, itemIndex)
      active.pageView.stageFor(target.page)?.appendChild(this.headMarker.el)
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
    // spread, zoom re-render of a PDF) needs that page's markers drawn, and
    // the head marker on it only if the head is on that page.
    this.pageContainerEl.addEventListener(PAGE_RENDERED_EVENT, () => {
      this.markerOverlay.refresh()
      const active = this.activeTab()
      if (active) this.updateHeadMarker(active, false)
    })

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

    const markersToggle = this.root.querySelector<HTMLButtonElement>('#toggle-measure-markers-btn')!
    const setMarkersVisible = (visible: boolean): void => {
      this.pageContainerEl.classList.toggle('hide-measure-markers', !visible)
      markersToggle.innerHTML = icon(visible ? 'eye' : 'eye_off', 18)
      markersToggle.title = visible ? 'Hide measure markers' : 'Show measure markers'
      setPressed(markersToggle, visible)
    }
    setMarkersVisible(loadMeasureMarkersVisible())
    markersToggle.addEventListener('click', () => {
      const visible = this.pageContainerEl.classList.contains('hide-measure-markers')
      setMarkersVisible(visible)
      saveMeasureMarkersVisible(visible)
    })

    this.rescanMeasuresBtn.addEventListener('click', async () => {
      const active = this.activeTab()
      if (!active || active.kind !== 'pdf') return
      const count = active.pageView.points.length
      if (count > 0 && !window.confirm(`Clear and rescan all ${count} marked measure(s) for this file? This can't be undone.`)) return
      await this.stopActive() // the measures it's playing are about to go
      active.pageView.measures.clearAllPoints()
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
      else if (active) this.setZoomIndicator(active.pageView.getZoom())
    }
    this.zoomIndicatorEl.addEventListener('focus', () => this.zoomIndicatorEl.select())
    this.zoomIndicatorEl.addEventListener('keydown', (e) => {
      e.stopPropagation() // typing digits/arrows here must not trigger page-nav or other window-level shortcuts
      if (e.key === 'Enter') {
        commitTypedZoom()
        this.zoomIndicatorEl.blur()
      } else if (e.key === 'Escape') {
        const active = this.activeTab()
        if (active) this.setZoomIndicator(active.pageView.getZoom())
        this.zoomIndicatorEl.blur()
      }
    })
    this.zoomIndicatorEl.addEventListener('blur', commitTypedZoom)

    this.zoomOutBtn.addEventListener('click', () => this.zoomActiveTab(-1))
    this.zoomInBtn.addEventListener('click', () => this.zoomActiveTab(1))
    this.fitWidthBtn.addEventListener('click', () => this.fitActiveTabToWidth())
    this.fitHeightBtn.addEventListener('click', () => this.fitActiveTabToHeight())
    this.zoomResetBtn.addEventListener('click', () => this.setActiveTabZoom(1))
    this.bookModeBtn.addEventListener('click', () => {
      const active = this.activeTab()
      if (active) void this.setDisplayModeForActiveTab({ book: !displayMode(active).book })
    })
    this.scrollModeBtn.addEventListener('click', () => {
      const active = this.activeTab()
      if (active) void this.setDisplayModeForActiveTab({ scroll: !displayMode(active).scroll })
    })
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
        this.zoomActiveTab(e.deltaY < 0 ? 1 : -1)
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

    window.addEventListener('keydown', (e) => this.handleShortcut(e))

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
            const filename = baseName(path)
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

    // Dev hook: opens bytes as if dropped, for driving the app from a browser automation script (e.g. a smoke test).
    ;(window as unknown as { __lyricaOpenBytes: (bytes: Uint8Array, filename: string) => Promise<void> }).__lyricaOpenBytes = (bytes, filename) =>
      this.openBytes(bytes, filename, null)
  }

  /**
   * The practice view's keyboard shortcuts: Space play/pause, Esc put down
   * the marker tool or stop, arrows turn pages, F zen mode, M metronome, T/G
   * text/fingering marker (G because F is taken). Window-level, so they keep
   * working in zen mode with the controls hidden; ignored while this view is
   * hidden or the user is typing. Space and the arrows also leave a focused
   * button alone — Space presses it.
   */
  private handleShortcut(e: KeyboardEvent): void {
    if (!this.isVisible() || isTextEntry(e.target)) return
    const onButton = e.target instanceof HTMLButtonElement
    switch (e.key) {
      case ' ':
        if (onButton) return
        this.togglePlayPause()
        break
      case 'ArrowLeft':
        if (onButton) return
        this.goToPrevPage()
        break
      case 'ArrowRight':
        if (onButton) return
        this.goToNextPage()
        break
      case 'Escape':
        if (this.markerOverlay.activeTool) this.markerOverlay.setTool(null)
        else void this.stopActive()
        return
      default: {
        if (e.ctrlKey || e.metaKey || e.altKey) return
        const key = e.key.toLowerCase()
        if (key === 'f') this.toggleZenMode()
        else if (key === 'm' && !this.metronomeBtn.disabled) this.setMetronomeOn(!this.metronomeOn)
        else if ((key === 't' || key === 'g') && this.markerOverlay.available) this.toggleMarkerTool(key === 't' ? 'text' : 'fingering')
        else return
      }
    }
    e.preventDefault()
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
    return Math.max(0, indexAtOrBefore(measureTimes(tab), tab.headMs))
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
        const ms = measureTimes(tab)[saved.position]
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

  /** Scroll mode only: brings `el` (the playback cursor/head marker) into view if it has drifted out of the visible part of the page area. */
  private revealIfOffscreen(tab: TabState, el: HTMLElement): void {
    if (!displayMode(tab).scroll) return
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

  /** Arms `tab`'s loop over `region` (`[start_ms, end_ms]` in the 1.0x timeline), or clears it with `null`. */
  private async setLoop(tab: TabState, region: [number, number] | null): Promise<void> {
    tab.loopRegion = region
    if (this.activeHash !== tab.fileHash) return
    this.loopStatusEl.textContent = region ? LOOP_STATUS : ''
    await setLoopRegion(region)
  }

  /** The loop a `.mscz` selection plays: one pass over the selected measures, the one nearest the head. */
  private msczLoopRegion(tab: MsczTabState, range: MeasureRange | null): [number, number] | null {
    return (range && tab.timeline && loopRegionForElidRange(tab.timeline, range.startElid, range.endElid, tab.headMs)) || null
  }

  /** Makes `range` (or nothing) `tab`'s measure selection: arms the loop over it, moves the head to its start and updates the status text. The overlay's own highlight is the caller's business. */
  private applyMsczSelection(tab: MsczTabState, range: MeasureRange | null): void {
    tab.selection = range
    const region = this.msczLoopRegion(tab, range)
    void this.setLoop(tab, region)
    if (region) void this.seekActive(tab, region[0])
    if (this.activeHash === tab.fileHash) this.selectionStatusEl.textContent = range ? measureRangeText(range.startElid, range.endElid) : ''
  }

  /** The PDF twin of `applyMsczSelection`, which also highlights `range` on every pane (the one it was made on included — harmless). */
  private applyPdfSelection(tab: PdfTabState, range: PointRange | null): void {
    tab.selectedRange = range
    tab.pageView.setSelection(range)
    const region = range && loopRegionForPointRange(tab.pageView.points, range)
    void this.setLoop(tab, region)
    if (region) void this.seekActive(tab, region[0])
    if (this.activeHash === tab.fileHash) this.selectionStatusEl.textContent = range ? measureRangeText(range.startIndex, range.endIndex) : ''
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

  /**
   * "Go to measure": moves the head to the start of printed measure
   * `measureIndex` (0-based), turning to its page. A `.mscz` measure is
   * looked up by its printed position (`source_elid`), not its index in the
   * repeats-unrolled timeline — those only agree up to the first repeat — and
   * in a repeated section the pass nearest the head wins, as for a click.
   */
  private jumpToMeasure(measureIndex: number): void {
    const active = this.activeTab()
    if (!active) return
    if (active.kind === 'mscz') {
      const event = active.timeline && eventForElidNearHead(active.timeline, measureIndex, active.headMs)
      if (event) void this.seekActive(active, event.time_ms)
      else if (!active.timeline) {
        // No timeline (no desktop backend): no head to move, but the page can still turn.
        const element = active.pageView.getPositions()?.elements[measureIndex]
        if (element && !active.pageView.stageFor(element.page)) void active.pageView.showPage(element.page)
      }
      return
    }
    const point = active.pageView.points.find((p) => p.measure === measureIndex)
    if (point) void this.seekActive(active, point.time_ms)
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
    if (tab.kind === 'mscz' && tab.scrollMode) void tab.pageView.showPage(tab.pageView.page)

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
    setPressed(this.scrollModeBtn, displayMode(tab).scroll)
    this.updateBookModeAvailability(tab)
    // Re-flowing the page is a .mscz thing (a PDF's pages are fixed), and needs the desktop shell's Rust side.
    this.wideLayoutBtn.hidden = tab.kind !== 'mscz' || !isTauri()
    setPressed(this.wideLayoutBtn, tab.kind === 'mscz' && tab.wideLayout)
    void this.loadRatingForTab(tab)
    const markerHash = !isTracked(tab)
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

      this.showPageIndicator(tab.pageView.page, tab.pageView.pages, false)
      this.selectionStatusEl.textContent = tab.selection ? measureRangeText(tab.selection.startElid, tab.selection.endElid) : ''
      this.loopStatusEl.textContent = tab.loopRegion ? LOOP_STATUS : ''
      this.showZoom(tab)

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
        this.updateHeadMarker(tab)
      }
      this.updateStaffControls(tab)
      this.updateChordControls(tab)
    } else {
      tab.transportState = 'stopped'
      this.selectionStatusEl.textContent = tab.selectedRange ? measureRangeText(tab.selectedRange.startIndex, tab.selectedRange.endIndex) : ''
      this.loopStatusEl.textContent = tab.loopRegion ? LOOP_STATUS : ''
      this.calibrationStatusEl.textContent = measureCountText(tab)
      this.showZoom(tab)

      this.msczCursor.setItems(null)
      this.pdfCursor.setItems(tab.pageView.points)
      this.setPieces(null) // pieces index is .mscz-only — no raw XML to detect boundaries from in a PDF

      this.showPageIndicator(tab.pageView.page, tab.pageView.pages, tab.pageView.bookMode && !tab.pageView.scrollMode)
      // Always re-rendered on reactivation (see `PdfPageDisplay.showPage`) — and a remounted scroll strip must scroll back to its page.
      await tab.pageView.showPage(tab.pageView.page)
      this.updateHeadMarker(tab)

      const hasAudio = tab.pageView.points.length >= 2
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
    const points = tab.pageView.points
    const durationMs = Math.max(...points.map((p) => p.time_ms)) + pdfMeasureMs(tab)
    await loadPdfTempoMap(points, tab.numerator, durationMs)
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

    const before = tab.pageView.points
    tab.bpm = clean.bpm
    tab.numerator = clean.numerator
    tab.pageView.measures.retime(pdfMeasureMs(tab))
    const after = tab.pageView.points
    tab.headMs = remapPointTime(tab.headMs, before, after)
    if (tab.loopRegion) {
      const [start, end] = tab.loopRegion
      tab.loopRegion = [remapPointTime(start, before, after), remapPointTime(end, before, after)]
    }
    this.showPdfTempo(tab)

    if (isTracked(tab)) {
      void savePdfTempo(tab.fileHash, { bpm: tab.bpm, beats_per_measure: tab.numerator }).catch((e) =>
        console.error('Failed to save PDF tempo:', e),
      )
    }
    if (this.activeHash !== tab.fileHash) return
    this.pdfCursor.setItems(after)
    this.updateHeadMarker(tab)
    if (after.length >= 2) {
      await this.loadPdfTabTempoMap(tab)
      await setLoopRegion(tab.loopRegion)
    }
  }

  /** Shows/loads the current tab's "knowledge level" rating in the status bar — hidden entirely for a tab with no stable file_hash (desktop hashing failed, or running outside Tauri), since rating has nothing to key off. */
  private async loadRatingForTab(tab: TabState): Promise<void> {
    if (!isTauri() || !isTracked(tab)) {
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
    if (!active || active.path === null || !isTracked(active)) return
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
    if (!active || !isTracked(active)) return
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

  /** Syncs the zoom field and the +/- buttons to `tab`'s zoom. */
  private showZoom(tab: TabState): void {
    const zoom = tab.pageView.getZoom()
    const [min, max] = tab.kind === 'mscz' ? [MIN_ZOOM, MAX_ZOOM] : [PDF_MIN_ZOOM, PDF_MAX_ZOOM]
    this.setZoomIndicator(zoom)
    this.zoomOutBtn.disabled = zoom <= min
    this.zoomInBtn.disabled = zoom >= max
  }

  /** "Page 3 / 18" (or "Pages 3-4 / 18" for a two-page `spread`) and the prev/next buttons' state. */
  private showPageIndicator(page: number, pages: number, spread: boolean): void {
    this.navEl.style.display = pages > 1 ? 'flex' : 'none'
    this.pageIndicatorEl.textContent = spread ? `Pages ${page + 1}-${Math.min(page + 2, pages)} / ${pages}` : `Page ${page + 1} / ${pages}`
    this.prevBtn.disabled = page <= 0
    this.nextBtn.disabled = page >= pages - (spread ? 2 : 1)
  }

  /** Applies a typed zoom (1.0 = 100%) to the active tab, clamped to that kind's range; the field is re-synced to whatever was actually applied. */
  private setActiveTabZoom(zoom: number): void {
    this.activeTab()?.pageView.setZoom(zoom)
  }

  /** Zooms the active tab one step in (`direction` 1) or out (-1) — shared by the +/- buttons and ctrl+wheel. */
  private zoomActiveTab(direction: 1 | -1): void {
    const active = this.activeTab()
    if (!active) return
    const step = active.kind === 'mscz' ? ZOOM_STEP : PDF_ZOOM_STEP
    active.pageView.setZoom(active.pageView.getZoom() + direction * step)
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

  private fitActiveTabToWidth(): void {
    this.activeTab()?.pageView.setZoomToWidth(this.pageAreaAvailableSize().width)
  }

  private fitActiveTabToHeight(): void {
    this.activeTab()?.pageView.setZoomToHeight(this.pageAreaAvailableSize().height)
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
      tab.pageView.destroy()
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
      this.statusEl.textContent = `Failed to open ${filename}: ${errorMessage(e)}`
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
    const filename = baseName(path)
    this.beginLoading(filename)
    try {
      this.setLoadingStep('Reading file…')
      const { readFile } = await import('@tauri-apps/plugin-fs')
      const bytes = await readFile(path)
      await this.openBytes(bytes, filename, path)
    } catch (e) {
      console.error(`Failed to read ${path}:`, e)
      this.statusEl.textContent = `Failed to open ${filename}: ${errorMessage(e)}`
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
      this.showPageIndicator(page, pages, false)
      this.selectionStatusEl.textContent = ''
    }
    const onZoomChange = (): void => {
      const tabState = getTabState()
      if (this.activeHash === tabState.fileHash) this.showZoom(tabState)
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
      const event = tabState.timeline && eventForElidNearHead(tabState.timeline, elid, tabState.headMs)
      if (event) void this.seekActive(tabState, event.time_ms)
    })

    return { pageView, selectionOverlay }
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
      this.statusEl.textContent = `Failed to open ${filename}: ${errorMessage(e)}`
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
        fileHash = await hashBytes(originalBytes)
      } catch (e) {
        console.error('Failed to compute file hash:', e)
        this.statusEl.textContent = `${title} opened, but markers/tabs are unavailable: ${errorMessage(e)}`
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
      fileHash: fileHash ?? untrackedKey(),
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
      this.statusEl.textContent = `Failed to open ${filename}: ${errorMessage(e)}`
      return
    }

    const title = filename

    let fileHash: string | null = null
    if (isTauri()) {
      try {
        fileHash = await hashBytes(originalBytes)
      } catch (e) {
        console.error('Failed to compute file hash:', e)
        this.statusEl.textContent = `${title} opened, but calibration is unavailable: ${errorMessage(e)}`
      }
    }

    if (fileHash && this.tabs.has(fileHash)) {
      if (path) await this.recordAndNotifyRecentFile(path, fileHash, title)
      await this.switchToTab(fileHash)
      return
    }

    await this.stopAudioForTabSwitch(this.activeTab() ?? undefined)

    const pageView: PdfPageDisplay = new PdfPageDisplay(doc, this.pageContainerEl, {
      onPageChange: (page, pages, spread) => {
        if (this.activeHash === tabState.fileHash) this.showPageIndicator(page, pages, spread)
      },
      onZoomChange: () => {
        if (this.activeHash === tabState.fileHash) this.showZoom(tabState)
      },
      onPointsChange: (points) => this.handlePdfPointsChange(tabState, points),
      onSelect: (range) => {
        tabState.anchorIndex = range?.startIndex ?? null
        this.applyPdfSelection(tabState, range)
      },
      onSeek: (pointIndex, extend) => this.handlePdfSeek(tabState, pointIndex, extend),
    })
    pageView.measures.retime(pdfMeasureMs({ bpm: PDF_DEFAULT_BPM, numerator: PDF_DEFAULT_NUMERATOR })) // spacing for scans until the saved tempo loads

    const tabState: PdfTabState = {
      kind: 'pdf',
      fileHash: fileHash ?? untrackedKey(),
      path,
      title,
      doc,
      pageView,
      pageContainer: pageView.el,
      selectedRange: null,
      anchorIndex: null,
      numerator: PDF_DEFAULT_NUMERATOR,
      bpm: PDF_DEFAULT_BPM,
      speed: 1.0,
      loopRegion: null,
      transportState: 'stopped',
      headMs: 0,
    }

    let needsAutoScan = false
    if (fileHash) {
      try {
        const [points, tempo] = await Promise.all([listCalibrationPoints(fileHash), getPdfTempo(fileHash)])
        tabState.bpm = tempo.bpm
        tabState.numerator = tempo.beats_per_measure
        pageView.setPoints(points)
        // Space the points at this PDF's tempo — also fixes points saved by
        // older versions, which were always one second apart (240 BPM in 4).
        pageView.measures.retime(pdfMeasureMs(tabState))
        needsAutoScan = points.length === 0
      } catch (e) {
        console.error('Failed to load calibration points:', e)
      }

      if (path) {
        await this.recordAndNotifyRecentFile(path, fileHash, title)
      }
    }

    this.setLoadingStep('Rendering first page…')
    await pageView.showPage(0)

    this.tabs.set(tabState.fileHash, tabState)
    await this.activateTab(tabState)

    // Auto-scan only an uncalibrated PDF (fresh open, zero existing points) —
    // never re-scan one the user has already calibrated/corrected, which
    // would silently fight their edits. Runs after activateTab so the page is
    // already visible and the user isn't staring at a blank/unresponsive UI
    // while it works; renders each page to its own offscreen canvas (not one
    // on screen) so it doesn't interfere with the user navigating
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
          tab.pageView.measures.addPointsFromMeasureBoxes(boxes)
          setStatus(`Audiveris found ${boxes.length} measure(s) across ${tab.pageView.pages} page(s).`)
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
    const pageCount = tab.pageView.pages
    for (let pageNumber = 0; pageNumber < pageCount; pageNumber++) {
      if (!this.tabs.has(tab.fileHash)) return // tab closed mid-scan
      if (this.activeHash === tab.fileHash) {
        this.calibrationStatusEl.textContent = `Scanning for barlines: page ${pageNumber + 1} / ${pageCount}...`
      }
      try {
        const canvas = await renderPdfPage(tab.doc, pageNumber + 1, PDF_BASE_WIDTH * tab.pageView.getZoom())
        const pngBytes = await canvasToPngBytes(canvas)
        const systems = await detectBarlines(pngBytes)
        pageResults.push({ page: pageNumber, systems, canvasWidth: canvas.width, canvasHeight: canvas.height })
      } catch (e) {
        console.error(`Failed to scan page ${pageNumber + 1} for barlines:`, e)
      }
    }

    if (!this.tabs.has(tab.fileHash)) return
    tab.pageView.measures.addPointsFromBarlinesAcrossPages(pageResults)
    if (this.activeHash === tab.fileHash) {
      const count = pageResults.reduce((n, r) => n + r.systems.reduce((m, s) => m + s.barline_xs.length, 0), 0)
      this.calibrationStatusEl.textContent = `Auto-detected ${count} measure(s) across ${pageCount} page(s) — double-check them, the detector isn't always right.`
    }
  }

  /** A page turn (manual or playback-driven) starts reading at the new page's top-left, not wherever the previous page was scrolled to. */
  private scrollPageAreaToStart(): void {
    this.pageContainerEl.scrollTop = 0
    this.pageContainerEl.scrollLeft = 0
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

  /**
   * Puts the always-visible head marker on the measure `tab`'s head is in
   * (the last one starting at or before `headMs`). With `turnPage`, shows
   * that measure's page first if it isn't showing. Without, a head whose
   * page isn't showing — the user turned away from it — takes the marker
   * (and the playing-measure box) off the page rather than leaving it at the
   * same spot on a different page.
   */
  private updateHeadMarker(tab: TabState, turnPage = true): void {
    const index = indexAtOrBefore(measureTimes(tab), tab.headMs)
    const page = tab.kind === 'mscz' ? tab.timeline?.events[index]?.page : tab.pageView.points[index]?.page
    if (page === undefined) return
    if (turnPage && !tab.pageView.stageFor(page)) void tab.pageView.showPage(page)
    if (this.activeHash !== tab.fileHash) return
    const stage = tab.pageView.stageFor(page)
    if (!stage) {
      this.headMarker.el.remove()
      this.cursorBoxEl.remove()
      return
    }
    if (tab.kind === 'mscz') {
      const { bbox } = tab.timeline!.events[index]
      this.mountOverlaysOnPage(tab, page)
      const { width, height } = this.pageSize(tab, page)
      this.headMarker.setPosition((bbox.x / width) * 100, (bbox.y / height) * 100)
    } else {
      // A point's x/y are already fractions of its page.
      const point = tab.pageView.points[index]
      stage.appendChild(this.headMarker.el)
      this.headMarker.setPosition(point.x * 100, point.y * 100)
    }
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
      tab.pageView.setSelection(null)
    }
    if (this.activeHash === tab.fileHash) this.selectionStatusEl.textContent = ''
    await this.setLoop(tab, null)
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
      this.pdfCursor.setItems(active.pageView.points)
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
    if (active.kind === 'pdf') active.pageView.setPlayingIndex(null, null)
    active.transportState = 'stopped'
    // Head resets to the active loop's start if one is set (loop stays
    // armed across Stop, see setLoop), else to the start of the
    // piece being played — never all the way back to the top of a
    // multi-piece file.
    active.headMs = active.loopRegion?.[0] ?? (active.kind === 'mscz' ? pieceStartMs(active.timeline?.events ?? [], active.pieces, positionMs) : 0)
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
   * PDF: `PdfPageDisplay.setMode` re-arranges its own panes.
   */
  private async setDisplayModeForActiveTab(change: { book?: boolean; scroll?: boolean }): Promise<void> {
    const active = this.activeTab()
    if (!active) return
    if (change.book && active.kind === 'mscz' && active.wideLayout) return
    const book = change.book ?? displayMode(active).book
    const scroll = change.scroll ?? displayMode(active).scroll
    if (active.kind === 'mscz') {
      await this.setMsczDisplayMode(active, book, scroll)
    } else {
      this.headMarker.el.remove() // its pane may be about to go
      await active.pageView.setMode(book, scroll)
      this.updateHeadMarker(active, false) // back on whichever pane shows its page, without leaving the page being read
    }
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
    setPressed(this.bookModeBtn, displayMode(tab).book)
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
        this.statusEl.textContent = `Couldn't change the layout: ${errorMessage(e)}`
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
          this.statusEl.textContent = `Couldn't change the layout: ${errorMessage(e)}`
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

  /** A PDF's measure points changed (a scan, a rescan, a tempo change): saves them and refreshes what depends on them. */
  private handlePdfPointsChange(tab: PdfTabState, points: CalibrationPoint[]): void {
    if (isTracked(tab)) {
      void saveCalibrationPoints(tab.fileHash, points).catch((e) => console.error('Failed to save calibration points:', e))
    }
    if (this.activeHash !== tab.fileHash) return
    this.calibrationStatusEl.textContent = measureCountText(tab)
    this.updateHeadMarker(tab, false)
    const hasAudio = points.length >= 2
    this.renderTransportButtons(tab.transportState, hasAudio)
    for (const btn of Object.values(this.speedButtons)) btn.disabled = !hasAudio
    this.metronomeBtn.disabled = !hasAudio
  }

  /** A click on measure `pointIndex`: seeks there, or with shift selects (and loops) everything from the last-clicked measure (or the start of the current selection) to it. */
  private handlePdfSeek(tab: PdfTabState, pointIndex: number, extend: boolean): void {
    const anchor = tab.anchorIndex ?? tab.selectedRange?.startIndex ?? null
    if (extend && anchor !== null) {
      this.applyPdfSelection(tab, { startIndex: Math.min(anchor, pointIndex), endIndex: Math.max(anchor, pointIndex) })
      return
    }
    tab.anchorIndex = pointIndex
    const point = tab.pageView.points[pointIndex]
    if (point) void this.seekActive(tab, point.time_ms)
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
        const point = tab.pageView.points.find((p) => p.measure === measureIndex)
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
    void this.activeTab()?.pageView.prev()
  }

  private goToNextPage(): void {
    void this.activeTab()?.pageView.next()
  }
}

function isPdfFile(name: string): boolean {
  return /\.pdf$/i.test(name)
}

function isOpenableFile(name: string): boolean {
  return /\.(mscz|mscx|musicxml|mxl|xml|pdf)$/i.test(name)
}
