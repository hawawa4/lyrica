import { scoreFormatOf, getMeasurePositions, getMidi, type Positions, type WebMscore } from '../score-engine'
import { cacheGet, cacheKey, cachePut } from '../score-cache'
import { loadPdf, type PdfDocument } from '../pdf-engine'
import { PageView, ZOOM_STEP, MIN_ZOOM, MAX_ZOOM, PAGE_RENDERED_EVENT } from '../render/PageView'
import { SelectionOverlay, type MeasureRange } from '../render/SelectionOverlay'
import { BookPageView } from '../render/BookPageView'
import { ScrollPageView } from '../render/ScrollPageView'
import type { PointRange } from './CalibrationOverlay'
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
  recordRecentFile,
  hashBytes,
  getPdfTempo,
  listCalibrationPoints,
  saveCalibrationPoints,
  savePdfTempo,
  loadPdfTempoMap,
  getKnowledgeLevel,
  listPinnedFiles,
  pinFile,
  unpinFile,
  setKnowledgeLevel,
  detectPieces,
  getPlaybackPosition,
} from '../api-client'
import { MarkerOverlay, type MarkerHost, type MarkerTool } from './MarkerOverlay'
import { PiecesIndex } from './PiecesIndex'
import { TabBar, type TabInfo } from './TabBar'
import type { CalibrationPoint, KnowledgeLevel, Piece } from '../types'
import { saveSession, type Session } from '../session'
import {
  loadWideLayoutPref,
  saveWideLayoutPref,
  loadWideAspect,
  loadMeasureMarkersVisible,
  saveMeasureMarkersVisible,
  loadPiecesDrawerOpen,
  savePiecesDrawerOpen,
} from '../prefs'
import { initTheme } from '../theme'
import { icon } from '../icons'
import { setPressed, isTextEntry } from '../dom'
import { errorMessage, baseName, indexAtOrBefore } from '../util'
import {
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
import { PdfPageDisplay, PDF_MAX_ZOOM, PDF_MIN_ZOOM, PDF_ZOOM_STEP } from './practice/PdfPageDisplay'
import { PracticeToolbar } from './practice/PracticeToolbar'
import { Playhead, msczPageSize } from './practice/Playhead'
import { loadEngineScore, type LoadedScore } from './practice/score-loading'
import { scanPdfMeasures } from './practice/pdf-measures'
import { installFileDrop } from './practice/file-drop'
import { TouchGestures } from './practice/touch-gestures'

/** Status-chip text for a selection of 0-based measures `first`..`last`, numbered from 1 like the printed score. */
function measureRangeText(first: number, last: number): string {
  return first === last ? `Measure ${first + 1}` : `Measures ${first + 1}–${last + 1}`
}

const LOOP_STATUS = 'Looping the selection'
/** Below this width (app.css's breakpoint) the pieces list is a drawer over the sheet rather than a column beside it. */
const NARROW_SCREEN = window.matchMedia('(max-width: 760px)')
const PREPARING_PLAYBACK = 'Preparing playback…'
/** Pages rendered ahead before a background MIDI export ties up the engine (see `preparePlayback`). */
const PREFETCH_PAGES = 2

function measureCountText(tab: PdfTabState): string {
  return `${tab.pageView.points.length} measure(s) detected.`
}

/** Whether `tab` has anything to play: a `.mscz` timeline (desktop only), or at least two PDF measures to derive a tempo from. */
function playable(tab: TabState): boolean {
  return tab.kind === 'mscz' ? tab.timeline !== null : tab.pageView.points.length >= 2
}

/**
 * The practice screen: toolbar, pieces sidebar, page area and tab bar for
 * the open files. Each open file is a tab (`TabState`, keyed by content
 * hash) that keeps its own pages, selection, loop and head, so switching
 * tabs swaps them wholesale; the audio engine, the toolbar and the playhead
 * are shared, and re-pointed at whichever tab is active.
 *
 * `openBytes` is the single entry point every way of opening a file funnels
 * through (the library, drag-drop, the browser's file picker, a restored
 * session).
 */
export class PracticeView {
  readonly root: HTMLDivElement

  private readonly toolbar: PracticeToolbar
  private readonly tabBar: TabBar
  private readonly piecesIndex: PiecesIndex
  private readonly markerOverlay: MarkerOverlay
  private readonly playhead: Playhead
  /** The scrolling page area the active tab's pages are mounted in. */
  private readonly pageContainerEl: HTMLDivElement
  private readonly emptyStateEl: HTMLDivElement
  /** The PDF-only buttons floating over the page (measure markers on/off, rescan). */
  private readonly pdfControlsEl: HTMLDivElement
  private readonly rescanMeasuresBtn: HTMLButtonElement
  private readonly dropOverlay: HTMLDivElement
  private readonly loadingOverlayEl: HTMLDivElement
  private readonly loadingTitleEl: HTMLDivElement
  private readonly loadingStepEl: HTMLDivElement
  /** How many opens are in flight — the loading overlay stays up until the last one finishes. */
  private loadingCount = 0

  /** The zoom each tab was last fitted to width at — while it's still at it, the page area drops its side padding (see `fitToWidth`). */
  private readonly fitWidthZoom = new WeakMap<TabState, number>()
  private readonly tabs = new Map<string, TabState>()
  private activeHash: string | null = null
  /** Whether the click track is on — a global setting (the audio engine has one player), kept across tab switches. */
  private metronomeOn = false
  /**
   * Layout changes (display mode, wide page) run one at a time, in order.
   * Each rebuilds the page display around the tab's score over several
   * awaits; two interleaved used to leave pages of both in the strip — one
   * set built for a score the other had just replaced, whose clicks moved
   * the head onto pages that weren't the ones on screen.
   */
  private layoutQueue: Promise<void> = Promise.resolve()
  /** Whether the pieces list is open (for a multi-piece score) — one choice for every tab, remembered across launches. */
  private piecesOpen = loadPiecesDrawerOpen()
  /** The active tab's pieces, as last shown — what the pieces toggle is for. */
  private shownPieces: Piece[] | null = null
  /** True while `restoreSession` is still reopening files — see `persistSession`. */
  private restoringSession = false

  /** Called every time a file finishes opening and is recorded as a recent file — lets the library view refresh its recent-files list without this view needing to know it exists. */
  private onFileOpenedCallback: (() => void) | null = null

  constructor(container: HTMLElement) {
    initTheme()

    this.root = document.createElement('div')
    this.root.id = 'app'
    this.root.innerHTML = `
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
    const q = <T extends Element>(selector: string): T => this.root.querySelector<T>(selector)!

    this.pageContainerEl = q('#page')
    this.emptyStateEl = q('#empty-state')
    this.pdfControlsEl = q('#pdf-controls')
    this.rescanMeasuresBtn = q('#rescan-measures-btn')
    this.dropOverlay = q('#drop-overlay')
    this.loadingOverlayEl = q('#loading-overlay')
    this.loadingTitleEl = q('.loading-title')
    this.loadingStepEl = q('.loading-step')

    this.toolbar = new PracticeToolbar({
      openFile: (file) => void file.arrayBuffer().then((buffer) => this.openBytes(new Uint8Array(buffer), file.name, null)),
      toggleZen: () => this.toggleZenMode(),
      togglePieces: () => this.setPiecesOpen(!this.piecesOpen),
      playPause: () => this.togglePlayPause(),
      stop: () => void this.stopActive(),
      setSpeed: (speed) => this.setSpeed(speed),
      setStaffMode: (mode) => void this.setStaffMode(mode),
      toggleChords: () => void this.toggleChords(),
      toggleMetronome: () => this.setMetronomeOn(!this.metronomeOn),
      setPdfTempo: (bpm, beats) => {
        const active = this.activeTab()
        if (active?.kind === 'pdf') void this.applyPdfTempo(active, bpm, beats)
      },
      prevPage: () => void this.activeTab()?.pageView.prev(),
      nextPage: () => void this.activeTab()?.pageView.next(),
      goToMeasure: (measureIndex) => this.jumpToMeasure(measureIndex),
      zoomBy: (direction) => this.zoomActiveTab(direction),
      setZoom: (zoom) => this.activeTab()?.pageView.setZoom(zoom),
      fitWidth: () => {
        const active = this.activeTab()
        if (active) this.fitToWidth(active)
      },
      fitHeight: () => this.activeTab()?.pageView.setZoomToHeight(this.pageAreaAvailableSize().height),
      // Toggled against the state when the change gets its turn, not when it was clicked (see `queueLayoutChange`).
      toggleBookMode: () =>
        this.queueLayoutChange(async () => {
          const active = this.activeTab()
          if (active) await this.setDisplayModeForActiveTab({ book: !displayMode(active).book })
        }),
      toggleScrollMode: () =>
        this.queueLayoutChange(async () => {
          const active = this.activeTab()
          if (active) await this.setDisplayModeForActiveTab({ scroll: !displayMode(active).scroll })
        }),
      toggleWideLayout: () =>
        this.queueLayoutChange(async () => {
          const active = this.activeTab()
          if (active?.kind === 'mscz') await this.setWideLayoutForActiveTab(!active.wideLayout)
        }),
      toggleMarkerTool: (tool) => this.toggleMarkerTool(tool),
      togglePin: () => void this.togglePinForActiveTab(),
      setRating: (level) => void this.handleRatingChange(level),
    })
    this.root.prepend(this.toolbar.el)

    const emptyLibraryBtn = q<HTMLButtonElement>('#empty-library-btn')
    const emptyOpenBtn = q<HTMLButtonElement>('#empty-open-btn')
    if (isTauri()) {
      emptyLibraryBtn.hidden = false
      emptyLibraryBtn.addEventListener('click', () => (location.hash = '#/library'))
    } else {
      emptyOpenBtn.hidden = false
      emptyOpenBtn.addEventListener('click', () => this.toolbar.pickFile())
    }
    q('#zen-exit-btn').addEventListener('click', () => this.toggleZenMode())

    this.tabBar = new TabBar(q('#tab-bar'))
    this.tabBar.onSwitch((hash) => void this.switchToTab(hash))
    this.tabBar.onClose((hash) => this.closeTab(hash))
    this.tabBar.onAdd(() => (location.hash = '#/library'))

    this.piecesIndex = new PiecesIndex(q('#pieces-index'))
    this.piecesIndex.onJumpToElid((elid) => {
      this.jumpToElid(elid)
      if (NARROW_SCREEN.matches) this.setPiecesOpen(false) // there it's a drawer over the sheet: get it out of the way
    })
    this.piecesIndex.onClose(() => this.setPiecesOpen(false))

    this.playhead = new Playhead(this.pageContainerEl, () => this.activeTab())

    this.markerOverlay = new MarkerOverlay()
    this.markerOverlay.onToolChange((tool) => this.toolbar.setMarkerTool(tool))
    this.markerOverlay.onError((message) => this.toolbar.setStatus(message))

    // Any stage of the active tab switching page (navigation, book-mode
    // spread, zoom re-render of a PDF) needs that page's markers drawn, and
    // the head marker on it only if the head is on that page.
    this.pageContainerEl.addEventListener(PAGE_RENDERED_EVENT, () => {
      this.markerOverlay.refresh()
      const active = this.activeTab()
      if (active) this.playhead.place(active, false)
    })

    /** Ctrl/Cmd+scroll zooms the page, like a PDF viewer or image editor, instead of scrolling the page area. */
    this.pageContainerEl.addEventListener(
      'wheel',
      (e) => {
        if (!e.ctrlKey && !e.metaKey) return
        e.preventDefault()
        this.zoomActiveTab(e.deltaY < 0 ? 1 : -1)
      },
      { passive: false },
    )

    // Swipe to turn pages, pinch to zoom, long-press-drag to select a loop (touch only — see TouchGestures).
    new TouchGestures(this.pageContainerEl, () => {
      const active = this.activeTab()
      if (!active) return null
      const { book, scroll } = displayMode(active)
      const [minZoom, maxZoom] = zoomLimits(active)
      return { content: active.pageContainer, nav: active.pageView, minZoom, maxZoom, pageStep: scroll ? 0 : book ? 2 : 1 }
    })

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
      if ((e.target as Element | null)?.closest('.page-stage:not(.book-spread)')) return
      const active = this.activeTab()
      if (active) void this.clearSelection(active)
    })

    const markersToggle = q<HTMLButtonElement>('#toggle-measure-markers-btn')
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
    this.rescanMeasuresBtn.addEventListener('click', () => void this.rescanMeasures())

    window.addEventListener('keydown', (e) => this.handleShortcut(e))

    installFileDrop({
      accepting: () => this.isVisible(),
      showOverlay: (visible) => (this.dropOverlay.style.display = visible ? 'flex' : 'none'),
      open: (bytes, filename, path) => void this.openBytes(bytes, filename, path),
    })

    // Dev hook: opens bytes as if dropped, for driving the app from a browser automation script (e.g. a smoke test).
    ;(window as unknown as { __lyricaOpenBytes: (bytes: Uint8Array, filename: string) => Promise<void> }).__lyricaOpenBytes = (bytes, filename) =>
      this.openBytes(bytes, filename, null)
  }

  // ───────────── Public API ─────────────

  /** Called every time a file finishes opening and is recorded as a recent file. */
  onFileOpened(callback: () => void): void {
    this.onFileOpenedCallback = callback
  }

  hasTabs(): boolean {
    return this.tabs.size > 0
  }

  setVisible(visible: boolean): void {
    this.root.style.display = visible ? '' : 'none'
    if (visible) this.followWideAspect() // the width may have been changed in the settings meanwhile
  }

  /** Opens a file's bytes (`path`: where it was read from, if known — needed to reopen it later), as a new tab or by switching to the one already showing it. */
  async openBytes(bytes: Uint8Array, filename: string, path: string | null): Promise<void> {
    this.beginLoading(filename)
    try {
      if (/\.pdf$/i.test(filename)) await this.openPdfBytes(bytes, filename, path)
      else await this.openMsczBytes(bytes, filename, path)
    } catch (e) {
      console.error(`Failed to open ${filename}:`, e)
      this.toolbar.setStatus(`Failed to open ${filename}: ${errorMessage(e)}`)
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
      await this.openBytes(await readFile(path), filename, path)
    } catch (e) {
      console.error(`Failed to read ${path}:`, e)
      this.toolbar.setStatus(`Failed to open ${filename}: ${errorMessage(e)}`)
    } finally {
      this.endLoading()
    }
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
        if (tab.kind === 'mscz' && tab.preparingPlayback) {
          tab.pendingPosition = saved.position // no timeline to place it on yet — `catchUpPlayback` does once there is
          continue
        }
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

  // ───────────── Shortcuts and session ─────────────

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
        void this.activeTab()?.pageView.prev()
        break
      case 'ArrowRight':
        if (onButton) return
        void this.activeTab()?.pageView.next()
        break
      case 'Escape':
        if (this.markerOverlay.activeTool) this.markerOverlay.setTool(null)
        else void this.stopActive()
        return
      default: {
        if (e.ctrlKey || e.metaKey || e.altKey) return
        const key = e.key.toLowerCase()
        if (key === 'f') this.toggleZenMode()
        else if (key === 'm' && this.toolbar.metronomeAvailable) this.setMetronomeOn(!this.metronomeOn)
        else if ((key === 't' || key === 'g') && this.markerOverlay.available) this.toggleMarkerTool(key === 't' ? 'text' : 'fingering')
        else return
      }
    }
    e.preventDefault()
  }

  /** Writes the open files and their head positions to storage — a no-op while a restore is still opening them, which would otherwise save a partial list. */
  private persistSession(): void {
    if (!isTauri() || this.restoringSession) return
    const withPath = Array.from(this.tabs.values()).filter((t) => t.path !== null)
    saveSession({
      // `SessionTab.position`: the index of the measure the head is in.
      tabs: withPath.map((t) => ({
        path: t.path!,
        position: t.kind === 'mscz' && t.pendingPosition !== null ? t.pendingPosition : Math.max(0, indexAtOrBefore(measureTimes(t), t.headMs)),
      })),
      activePath: this.activeTab()?.path ?? null,
    })
  }

  private isVisible(): boolean {
    return this.root.style.display !== 'none'
  }

  private toggleZenMode(): void {
    this.root.classList.toggle('zen-mode')
  }

  // ───────────── Tabs ─────────────

  private activeTab(): TabState | null {
    return this.activeHash ? (this.tabs.get(this.activeHash) ?? null) : null
  }

  /** Mounts `tab`'s pages in the page area, points the toolbar, sidebar, markers, playhead and audio engine at it, and restores its selection, loop and head. */
  private async activateTab(tab: TabState): Promise<void> {
    this.activeHash = tab.fileHash
    this.pageContainerEl.replaceChildren(tab.pageContainer)
    this.emptyStateEl.style.display = 'none'
    this.pdfControlsEl.style.display = tab.kind === 'pdf' ? 'flex' : 'none'

    this.toolbar.showFor(tab.kind)
    this.toolbar.setTitle(tab.title)
    if (tab.kind === 'mscz') {
      this.toolbar.setPlaybackText(tab.preparingPlayback ? PREPARING_PLAYBACK : '')
      this.catchUpPlayback(tab)
    }
    this.toolbar.setLoopText(tab.loopRegion ? LOOP_STATUS : '')
    this.showDisplayModes(tab)
    this.showZoom(tab)
    this.showStaffAndChords(tab)
    void this.loadRatingForTab(tab)
    const markerHash = !isTracked(tab)
      ? null
      : tab.kind === 'mscz' && tab.wideLayout
        ? `${tab.fileHash}-wide` // markers are page positions, which only mean something in the layout they were placed on
        : tab.fileHash
    this.toolbar.setMarkerToolsAvailable(markerHash !== null)
    void this.markerOverlay.setTab(tab.pageContainer, markerHash, this.markerHostFor(tab))

    tab.transportState = 'stopped'
    this.playhead.stop(tab)
    this.playhead.follow(tab)

    if (tab.kind === 'mscz') {
      // A remounted scroll-mode strip starts at scrollTop 0 — return to the page the user was on.
      if (tab.scrollMode) void tab.pageView.showPage(tab.pageView.page)
      this.playhead.mountOn(tab, tab.pageView.page)
      // The page display's onPageChange normally pushes each page's measure
      // boxes to the selection overlay, but it's ignored for an inactive tab —
      // and a new tab shows its first page before it's active. So sync here.
      const positions = tab.pageView.getPositions()
      if (positions) tab.selectionOverlay.resync(positions.elements, tab.pageView.page)
      this.toolbar.setPage(tab.pageView.page, tab.pageView.pages, false)
      this.toolbar.setSelectionText(tab.selection ? measureRangeText(tab.selection.startElid, tab.selection.endElid) : '')
      this.setPieces(tab.pieces)
    } else {
      this.toolbar.setPdfTempo(tab.bpm, tab.numerator)
      this.toolbar.setSelectionText(tab.selectedRange ? measureRangeText(tab.selectedRange.startIndex, tab.selectedRange.endIndex) : '')
      this.toolbar.setMeasuresText(measureCountText(tab))
      this.setPieces(null) // pieces are .mscz-only — a PDF has no score XML to find them in
      this.toolbar.setPage(tab.pageView.page, tab.pageView.pages, tab.pageView.bookMode && !tab.pageView.scrollMode)
      // Always re-rendered on reactivation (see `PdfPageDisplay.showPage`) — and a remounted scroll strip must scroll back to its page.
      await tab.pageView.showPage(tab.pageView.page)
    }
    this.playhead.place(tab)

    const hasAudio = playable(tab)
    this.toolbar.setTransport('stopped', hasAudio)
    if (hasAudio) await this.loadAudio(tab)
    // A selection made while playback was still being prepared couldn't become a loop yet.
    if (tab.kind === 'mscz' && tab.timeline && tab.selection && !tab.loopRegion) this.applyMsczSelection(tab, tab.selection)
    this.renderTabBar()
  }

  private async switchToTab(fileHash: string): Promise<void> {
    if (fileHash === this.activeHash) return
    const tab = this.tabs.get(fileHash)
    if (!tab) return
    await this.releaseAudio(this.activeTab())
    await this.activateTab(tab)
    this.persistSession()
    this.followWideAspect()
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
        void this.releaseAudio(null).then(() => this.activateTab(next))
      } else {
        void this.releaseAudio(null)
        this.pageContainerEl.replaceChildren(this.emptyStateEl)
        this.emptyStateEl.style.display = 'flex'
        this.pdfControlsEl.style.display = 'none'
        this.toolbar.showFor(null)
        void this.markerOverlay.setTab(null, null, null)
        this.setPieces(null)
      }
    }
    this.renderTabBar()
    this.persistSession()
  }

  private renderTabBar(): void {
    const tabInfos: TabInfo[] = Array.from(this.tabs.values()).map((t) => ({ fileHash: t.fileHash, title: t.title, kind: t.kind }))
    this.tabBar.setTabs(tabInfos, this.activeHash)
  }

  /**
   * Shows `pieces` (the active tab's) in the pieces list. The list is a
   * drawer, open or closed by the user's choice (`setPiecesOpen`) — and only
   * ever there for a score with several pieces: a single-piece score has no
   * use for it, so it gets neither the drawer nor its toggle.
   */
  private setPieces(pieces: Piece[] | null): void {
    this.shownPieces = pieces
    this.piecesIndex.setPieces(pieces)
    this.showPiecesDrawer()
  }

  /** Opens or closes the pieces drawer, remembering the choice. A page fitted to the width is fitted again to the width it now has. */
  private setPiecesOpen(open: boolean): void {
    this.piecesOpen = open
    savePiecesDrawerOpen(open)
    const active = this.activeTab()
    const fitted = active !== null && this.fitWidthZoom.get(active) === active.pageView.getZoom()
    this.showPiecesDrawer()
    if (fitted && active && !NARROW_SCREEN.matches) this.fitToWidth(active)
  }

  private showPiecesDrawer(): void {
    const multiPiece = (this.shownPieces?.length ?? 0) > 1
    // `no-sidebar` drops the sidebar's grid column; `pieces-open` shows it (as an overlay drawer on a narrow screen).
    this.root.classList.toggle('no-sidebar', !multiPiece || !this.piecesOpen)
    this.root.classList.toggle('pieces-open', multiPiece && this.piecesOpen)
    this.toolbar.setPiecesToggle(multiPiece, this.piecesOpen)
  }

  /** Shows `tab`'s "knowledge level" rating and pin — hidden for a tab with no stable file hash (hashing failed, or no desktop backend), since there's nothing to store them under. */
  private async loadRatingForTab(tab: TabState): Promise<void> {
    const rateable = isTauri() && isTracked(tab)
    this.toolbar.showRating(rateable)
    if (!rateable) return
    void this.loadPinForTab(tab)
    let level: KnowledgeLevel | null = null
    try {
      level = await getKnowledgeLevel(tab.fileHash)
    } catch (e) {
      console.error('Failed to load knowledge level:', e)
    }
    if (this.activeHash === tab.fileHash) this.toolbar.setRating(level) // unless the tab switched again meanwhile
  }

  /** Syncs the pin button to whether `tab` is in the pinned list — offered only for a file with a path on disk, like the library's pin. */
  private async loadPinForTab(tab: TabState): Promise<void> {
    if (tab.path === null) {
      this.toolbar.setPinned(null)
      return
    }
    let pinned = false
    try {
      pinned = (await listPinnedFiles()).some((p) => p.file_hash === tab.fileHash)
    } catch (e) {
      console.error('Failed to load pinned files:', e)
    }
    if (this.activeHash === tab.fileHash) this.toolbar.setPinned(pinned)
  }

  private async togglePinForActiveTab(): Promise<void> {
    const active = this.activeTab()
    if (!active || active.path === null || !isTracked(active)) return
    const pin = !this.toolbar.pinned
    try {
      if (pin) await pinFile(active.path, active.fileHash, active.title)
      else await unpinFile(active.fileHash)
    } catch (e) {
      console.error('Failed to toggle pin:', e)
      return
    }
    if (this.activeHash === active.fileHash) this.toolbar.setPinned(pin)
  }

  private async handleRatingChange(level: KnowledgeLevel | null): Promise<void> {
    const active = this.activeTab()
    if (!active || !isTracked(active)) return
    try {
      this.toolbar.setRating(await setKnowledgeLevel(active.fileHash, level))
    } catch (e) {
      console.error('Failed to set knowledge level:', e)
    }
  }

  // ───────────── Opening files ─────────────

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

  /** Records the file in the recent-files list and tells the library view to refresh. */
  private async recordAndNotifyRecentFile(path: string, fileHash: string, title: string): Promise<void> {
    try {
      await recordRecentFile(path, fileHash, title)
    } catch (e) {
      console.error('Failed to record recent file:', e)
    }
    this.onFileOpenedCallback?.()
  }

  private async openMsczBytes(bytes: Uint8Array, filename: string, path: string | null): Promise<void> {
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
    const wideAspect = loadWideAspect()

    // Hashed from `originalBytes`, not any upgraded re-save of it — markers
    // and ratings stay anchored to "this piece" across an upgrade round-trip.
    // First, before the (slow) engine load: the hash keys the score cache,
    // and a file that's already open needn't be loaded at all.
    let fileHash: string | null = null
    let warning = '' // shown once the tab is up (activating it clears the status chip)
    if (isTauri()) {
      try {
        this.setLoadingStep('Checking file…')
        fileHash = await hashBytes(originalBytes)
      } catch (e) {
        console.error('Failed to compute file hash:', e)
        warning = `${filename} opened, but markers and ratings are unavailable: ${errorMessage(e)}`
      }
    }

    // Reopening a file that's already open as a tab just switches to it,
    // rather than creating a duplicate tab for the same score — still record
    // it as just-opened so its recency bumps in the library view's recent
    // list, exactly as if a fresh tab had been created.
    const open = fileHash ? this.tabs.get(fileHash) : undefined
    if (fileHash && open) {
      if (path) await this.recordAndNotifyRecentFile(path, fileHash, open.title)
      await this.switchToTab(fileHash)
      return
    }

    this.setLoadingStep('Loading score…')
    let loaded: LoadedScore
    try {
      loaded = await loadEngineScore(originalBytes, format, wideLayout ? wideAspect : null, fileHash, fileTitle(filename), (step) =>
        this.setLoadingStep(step),
      )
    } catch (e) {
      this.toolbar.setStatus(`Failed to open ${filename}: ${errorMessage(e)}`)
      return
    }
    const { score, metadata, loadedBytes } = loaded
    const title = loaded.title || filename
    if (warning) warning = warning.replace(filename, title)

    await this.releaseAudio(this.activeTab())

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
      loadedBytes,
      preparingPlayback: null,
      pendingPosition: null,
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
      wideAspect,
      filename,
      transportState: 'stopped',
      headMs: 0,
      bookMode: false,
      scrollMode: false,
    }

    this.setLoadingStep('Laying out pages…')
    await pageView.setScore(score, metadata.pages)
    this.setLoadingStep('Rendering first page…')
    await pageView.showPage(0)

    let prepareInBackground = false
    if (isTauri() && fileHash) {
      this.setLoadingStep('Finding pieces…')
      try {
        // MusicXML has no `.mscx` of its own: detect from the imported score.
        tabState.pieces = await detectPieces(isMusicXml ? loadedBytes : originalBytes)
      } catch (e) {
        console.error('Failed to detect pieces:', e)
      }
      // A cached MIDI makes playback quick to set up, so it's ready with the
      // tab; otherwise exporting it can take minutes on a tablet — the score
      // opens for reading first, and playback follows (`preparePlayback`).
      const midi = await cacheGet(cacheKey(fileHash, { wideAspect: null }, 'midi'))
      if (midi) {
        this.setLoadingStep('Building playback timeline…')
        try {
          Object.assign(tabState, await this.buildTimeline(score, pageView.getPositions(), loadedBytes, midi))
        } catch (e) {
          console.error('Failed to build the timeline from the cached MIDI:', e)
          prepareInBackground = true
        }
      } else {
        prepareInBackground = true
      }
      if (path) await this.recordAndNotifyRecentFile(path, fileHash, title)
    }

    if (prepareInBackground) tabState.preparingPlayback = this.preparePlayback(tabState)
    else this.setLoadingStep('Loading audio…')
    this.tabs.set(tabState.fileHash, tabState)
    await this.activateTab(tabState)
    if (warning) this.toolbar.setStatus(warning)
    this.persistSession()
  }

  /** The timeline (and what else the MIDI says: staves, chord-symbol channels) for `score`, whose engine bytes are `loadedBytes`, from its MIDI export. */
  private async buildTimeline(
    score: WebMscore,
    positions: Positions | null,
    loadedBytes: Uint8Array,
    midiBytes: Uint8Array,
  ): Promise<Pick<MsczTabState, 'midiBytes' | 'timeline' | 'staffRoles' | 'chordStreams' | 'playChords'>> {
    const { timeline, staff_roles, chord_streams, chords_default_on } = await importTimeline(
      positions ?? (await getMeasurePositions(score)),
      midiBytes,
      loadedBytes,
    )
    return { midiBytes, timeline, staffRoles: staff_roles, chordStreams: chord_streams, playChords: chords_default_on }
  }

  /**
   * Builds `tab`'s playback (MIDI export, timeline) in the background while
   * its pages can already be read — the export is the slowest part of
   * opening a long score (minutes for a full OST on a tablet). The engine
   * works one job at a time, so the next pages are rendered first: turning
   * to them mustn't wait behind the export. Play stays unavailable (with a
   * chip saying why) until it's done; then the tab gets its audio, if it's
   * the one showing, and the MIDI is cached for next time.
   *
   * The result is dropped if the tab was closed or its score replaced (a
   * layout change) meanwhile — that path starts its own.
   */
  private async preparePlayback(tab: MsczTabState): Promise<void> {
    const { score, loadedBytes } = tab
    const current = (): boolean => this.tabs.get(tab.fileHash) === tab && tab.score === score
    // Starts after the caller has registered the tab, which `current()` checks for.
    await Promise.resolve()
    try {
      if (tab.pageView instanceof PageView) {
        for (let i = 1; i <= PREFETCH_PAGES; i++) await tab.pageView.prefetch(tab.pageView.page + i)
      }
      if (!current()) return
      const midi = await getMidi(score)
      if (!current()) return
      void cachePut(cacheKey(tab.fileHash, { wideAspect: null }, 'midi'), midi)
      const built = await this.buildTimeline(score, tab.pageView.getPositions(), loadedBytes, midi)
      if (!current()) return
      Object.assign(tab, built)
      if (this.activeTab() === tab) await this.playbackReady(tab)
    } catch (e) {
      if (!current()) return
      console.error('Failed to prepare playback:', e)
      if (this.activeTab() === tab) this.toolbar.setStatus(`Playback isn't available: ${errorMessage(e)}`)
    } finally {
      if (tab.score === score) tab.preparingPlayback = null
      if (this.activeTab() === tab && !tab.preparingPlayback) this.toolbar.setPlaybackText('')
    }
  }

  /** The active tab's playback just became available (see `preparePlayback`): what `activateTab` would have done with it. */
  private async playbackReady(tab: MsczTabState): Promise<void> {
    this.catchUpPlayback(tab)
    this.playhead.follow(tab)
    this.playhead.place(tab, false)
    this.showStaffAndChords(tab)
    this.toolbar.setTransport(tab.transportState, true)
    await this.loadAudio(tab)
    if (tab.selection && !tab.loopRegion) this.applyMsczSelection(tab, tab.selection)
    this.persistSession()
  }

  /** What had to wait for `tab`'s timeline: a restored session's head position. (A selection made meanwhile becomes a loop in `playbackReady`/`activateTab`.) */
  private catchUpPlayback(tab: MsczTabState): void {
    if (tab.pendingPosition === null || !tab.timeline) return
    const ms = measureTimes(tab)[tab.pendingPosition]
    if (ms !== undefined) tab.headMs = ms
    tab.pendingPosition = null
  }

  /**
   * Builds the page display and selection overlay for a `.mscz` tab in one
   * of the display modes: a single page (`PageView` + `SelectionOverlay`), a
   * book spread (`BookPageView`) or the scroll strip (`ScrollPageView`) — the
   * latter two own an equivalent pair internally. `getTabState` is lazy
   * because the tab state is built from this method's result: the callbacks
   * only ever run once it exists.
   */
  private createMsczPageDisplay(
    pageContainer: HTMLDivElement,
    bookMode: boolean,
    scrollMode: boolean,
    getTabState: () => MsczTabState,
  ): { pageView: PageDisplay; selectionOverlay: SelectionSource } {
    // A page turn starts reading at the new page's top-left, not wherever the previous one was
    // scrolled to (scroll mode already scrolls each page to its own top, `ScrollPageView.showPage`).
    let shownPage: number | null = null
    const onPageChange = (page: number, pages: number): void => {
      const tabState = getTabState()
      const turned = page !== shownPage
      shownPage = page
      if (this.activeHash !== tabState.fileHash) return
      if (turned && !scrollMode) {
        this.pageContainerEl.scrollTop = 0
        this.pageContainerEl.scrollLeft = 0
      }
      this.toolbar.setPage(page, pages, false)
      this.toolbar.setSelectionText('')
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

  private async openPdfBytes(bytes: Uint8Array, filename: string, path: string | null): Promise<void> {
    this.setLoadingStep('Loading PDF…')

    // pdf.js's getDocument() transfers `data.buffer` into its worker, which
    // detaches it — exactly like webmscore's worker does (see
    // openMsczBytes). Reading `bytes` afterwards (to hash it) would silently
    // fail, which once quietly broke measure loading and the recent list for
    // every PDF. Keep a real copy first.
    const originalBytes = bytes.slice()

    let doc: PdfDocument
    try {
      doc = await loadPdf(bytes)
    } catch (e) {
      this.toolbar.setStatus(`Failed to open ${filename}: ${errorMessage(e)}`)
      return
    }
    const title = filename

    let fileHash: string | null = null
    let warning = '' // shown once the tab is up (activating it clears the status chip)
    if (isTauri()) {
      try {
        fileHash = await hashBytes(originalBytes)
      } catch (e) {
        console.error('Failed to compute file hash:', e)
        warning = `${title} opened, but its measures can't be saved: ${errorMessage(e)}`
      }
    }

    if (fileHash && this.tabs.has(fileHash)) {
      if (path) await this.recordAndNotifyRecentFile(path, fileHash, title)
      await this.switchToTab(fileHash)
      return
    }

    await this.releaseAudio(this.activeTab())

    const pageView: PdfPageDisplay = new PdfPageDisplay(doc, this.pageContainerEl, {
      onPageChange: (page, pages, spread) => {
        if (this.activeHash === tabState.fileHash) this.toolbar.setPage(page, pages, spread)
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
      if (path) await this.recordAndNotifyRecentFile(path, fileHash, title)
    }

    this.setLoadingStep('Rendering first page…')
    await pageView.showPage(0)

    this.tabs.set(tabState.fileHash, tabState)
    await this.activateTab(tabState)
    if (warning) this.toolbar.setStatus(warning)

    // Only an unmeasured PDF is scanned — never one whose measures were
    // already found (a rescan is the user's call). It runs in the background,
    // after the page is up.
    if (needsAutoScan) void this.scanMeasures(tabState)
  }

  // ───────────── PDF measures ─────────────

  private scanMeasures(tab: PdfTabState): Promise<void> {
    return scanPdfMeasures(tab, {
      isOpen: () => this.tabs.has(tab.fileHash),
      report: (text) => {
        if (this.activeHash === tab.fileHash) this.toolbar.setMeasuresText(text)
      },
    })
  }

  /** The rescan button: after confirming, clears the active PDF's measures and finds them again. */
  private async rescanMeasures(): Promise<void> {
    const active = this.activeTab()
    if (active?.kind !== 'pdf') return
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
  }

  /** A PDF's measure points changed (a scan, a rescan, a tempo change): saves them and refreshes what depends on them. */
  private handlePdfPointsChange(tab: PdfTabState, points: CalibrationPoint[]): void {
    if (isTracked(tab)) {
      void saveCalibrationPoints(tab.fileHash, points).catch((e) => console.error('Failed to save calibration points:', e))
    }
    if (this.activeHash !== tab.fileHash) return
    this.toolbar.setMeasuresText(measureCountText(tab))
    this.playhead.follow(tab)
    this.playhead.place(tab, false)
    this.toolbar.setTransport(tab.transportState, playable(tab))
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
      this.toolbar.setPdfTempo(tab.bpm, tab.numerator)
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
    if (isTracked(tab)) {
      void savePdfTempo(tab.fileHash, { bpm: tab.bpm, beats_per_measure: tab.numerator }).catch((e) => console.error('Failed to save PDF tempo:', e))
    }
    if (this.activeHash !== tab.fileHash) return
    this.toolbar.setPdfTempo(tab.bpm, tab.numerator)
    this.playhead.follow(tab)
    this.playhead.place(tab)
    if (playable(tab)) {
      await this.loadPdfTempoMap(tab)
      await setLoopRegion(tab.loopRegion)
    }
  }

  // ───────────── Selection, loop, seeking ─────────────

  /** Arms `tab`'s loop over `region` (`[start_ms, end_ms]` in the 1.0x timeline), or clears it with `null`. */
  private async setLoop(tab: TabState, region: [number, number] | null): Promise<void> {
    tab.loopRegion = region
    if (this.activeHash !== tab.fileHash) return
    this.toolbar.setLoopText(region ? LOOP_STATUS : '')
    await setLoopRegion(region)
  }

  /** Makes `range` (or nothing) `tab`'s measure selection: arms a loop over one pass of it (the one nearest the head), moves the head to its start and updates the status text. The overlay's own highlight is the caller's business. */
  private applyMsczSelection(tab: MsczTabState, range: MeasureRange | null): void {
    tab.selection = range
    const region = (range && tab.timeline && loopRegionForElidRange(tab.timeline, range.startElid, range.endElid, tab.headMs)) || null
    void this.setLoop(tab, region)
    if (region) void this.seekActive(tab, region[0])
    if (this.activeHash === tab.fileHash) this.toolbar.setSelectionText(range ? measureRangeText(range.startElid, range.endElid) : '')
  }

  /** The PDF twin of `applyMsczSelection`, which also highlights `range` on every pane (the one it was made on included — harmless). */
  private applyPdfSelection(tab: PdfTabState, range: PointRange | null): void {
    tab.selectedRange = range
    tab.pageView.setSelection(range)
    const region = range && loopRegionForPointRange(tab.pageView.points, range)
    void this.setLoop(tab, region)
    if (region) void this.seekActive(tab, region[0])
    if (this.activeHash === tab.fileHash) this.toolbar.setSelectionText(range ? measureRangeText(range.startIndex, range.endIndex) : '')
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
    if (this.activeHash === tab.fileHash) this.toolbar.setSelectionText('')
    await this.setLoop(tab, null)
  }

  /** A click on PDF measure `pointIndex`: seeks there, or with shift selects (and loops) everything from the last-clicked measure (or the start of the current selection) to it. */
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

  /**
   * Moves `tab`'s playback head to `targetMs` and the marker with it — in any
   * transport state (while playing, the engine follows). A seek outside the
   * loop clears the loop: an explicit seek wins over a standing loop.
   */
  private async seekActive(tab: TabState, targetMs: number): Promise<void> {
    tab.headMs = targetMs
    const [loopStart, loopEnd] = tab.loopRegion ?? [null, null]
    if (loopStart !== null && loopEnd !== null && (targetMs < loopStart || targetMs > loopEnd)) {
      await this.clearSelection(tab)
    }
    if (this.activeHash === tab.fileHash) await seekMidi(targetMs)
    this.playhead.resync()
    this.playhead.place(tab)
    this.persistSession()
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
   * Turns to a piece's first page. Pieces are detected from the score XML in
   * document order (crates/core/src/pieces.rs) — printed-measure (`elid`)
   * space, not the repeats-unrolled `measure_index`, so they're looked up by
   * `source_elid`.
   */
  private jumpToElid(elid: number): void {
    const active = this.activeTab()
    if (active?.kind !== 'mscz' || !active.timeline) return
    const event = active.timeline.events.find((e) => e.source_elid === elid)
    if (event && !active.pageView.stageFor(event.page)) void active.pageView.showPage(event.page)
  }

  // ───────────── Playback ─────────────

  /**
   * Stops the shared audio engine — there's one player for every tab, so a
   * tab that was playing or paused loses that the moment another tab needs
   * the engine. `departing` goes back to 'stopped' (its head stays where it
   * is) so reactivating it starts fresh rather than claiming to be paused.
   */
  private async releaseAudio(departing: TabState | null): Promise<void> {
    await stopMidi()
    this.playhead.pause()
    if (departing) departing.transportState = 'stopped'
    this.toolbar.setTransport('stopped', false)
  }

  /** Hands `tab`'s audio to the engine: its MIDI or (PDF) tempo map, speed, loop, metronome, and which staves and chord symbols sound. */
  private async loadAudio(tab: TabState): Promise<void> {
    this.setSpeed(tab.speed)
    if (tab.kind === 'mscz') {
      tab.midiBytes ??= await getMidi(tab.score) // cached: re-exporting a long score takes seconds
      await loadMidi(tab.midiBytes)
    } else {
      await this.loadPdfTempoMap(tab)
    }
    await setLoopRegion(tab.loopRegion)
    await setMetronomeEnabled(this.metronomeOn)
    if (tab.kind === 'mscz') {
      await this.applyStaffMode(tab)
      await this.applyChordPlayback(tab)
    }
  }

  /** Derives and loads the tempo map for a PDF's measure points, for metronome-only playback. */
  private async loadPdfTempoMap(tab: PdfTabState): Promise<void> {
    const points = tab.pageView.points
    const durationMs = Math.max(...points.map((p) => p.time_ms)) + pdfMeasureMs(tab)
    await loadPdfTempoMap(points, tab.numerator, durationMs)
  }

  private togglePlayPause(): void {
    const active = this.activeTab()
    if (!active) return
    if (active.transportState === 'playing') void this.pauseActive()
    else void this.playActive()
  }

  private async playActive(): Promise<void> {
    const active = this.activeTab()
    if (!active || active.transportState === 'playing') return

    if (active.transportState === 'paused') {
      await resumeMidi()
    } else {
      if (active.kind === 'pdf') {
        await this.loadPdfTempoMap(active)
        this.playhead.follow(active)
      }
      await playMidi(false)
      await setPlaybackSpeed(active.speed)
      await setLoopRegion(active.loopRegion)
      // The engine always starts from 0 — seek to wherever the head marker sits.
      if (active.headMs > 0) await seekMidi(active.headMs)
    }
    active.transportState = 'playing'
    this.playhead.start(active)
    this.toolbar.setTransport('playing', true)
  }

  private async pauseActive(): Promise<void> {
    const active = this.activeTab()
    if (!active || active.transportState !== 'playing') return
    await pauseMidi()
    this.playhead.pause()
    active.transportState = 'paused'
    this.toolbar.setTransport('paused', true)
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
    this.playhead.stop(active)
    active.transportState = 'stopped'
    // Back to the loop's start if one is armed (a loop survives Stop), else to
    // the start of the piece being played — never all the way back to the
    // top of a multi-piece file.
    active.headMs = active.loopRegion?.[0] ?? (active.kind === 'mscz' ? pieceStartMs(active.timeline?.events ?? [], active.pieces, positionMs) : 0)
    this.playhead.place(active)
    this.toolbar.setTransport('stopped', true)
    this.persistSession()
  }

  private setSpeed(speed: number): void {
    const active = this.activeTab()
    if (active) active.speed = speed
    this.toolbar.setSpeed(speed)
    void setPlaybackSpeed(speed)
  }

  private setMetronomeOn(on: boolean): void {
    this.metronomeOn = on
    this.toolbar.setMetronome(on)
    void setMetronomeEnabled(on)
  }

  /** The staff selector (only for a `.mscz` with a two-staff part) and the chord toggle (only for one with chord symbols), showing `tab`'s choices. */
  private showStaffAndChords(tab: TabState): void {
    const mscz = tab.kind === 'mscz' ? tab : null
    this.toolbar.setStaffControls(!!mscz && mscz.staffRoles.includes('upper') && mscz.staffRoles.includes('lower'), mscz?.staffMode ?? 'both')
    this.toolbar.setChordControls(!!mscz && mscz.chordStreams.length > 0, mscz?.playChords ?? false)
  }

  private async setStaffMode(mode: StaffMode): Promise<void> {
    const active = this.activeTab()
    if (active?.kind !== 'mscz') return
    active.staffMode = mode
    this.showStaffAndChords(active)
    await this.applyStaffMode(active)
  }

  private async applyStaffMode(tab: MsczTabState): Promise<void> {
    try {
      await setEnabledTracks(enabledTracksFor(tab.staffRoles, tab.staffMode))
    } catch (e) {
      console.error('Failed to set the playing staves:', e)
    }
  }

  private async toggleChords(): Promise<void> {
    const active = this.activeTab()
    if (active?.kind !== 'mscz' || active.chordStreams.length === 0) return
    active.playChords = !active.playChords
    this.showStaffAndChords(active)
    await this.applyChordPlayback(active)
  }

  /** Always sent — an empty list un-mutes whatever the previous tab muted. */
  private async applyChordPlayback(tab: MsczTabState): Promise<void> {
    try {
      await setMutedStreams(tab.playChords ? [] : tab.chordStreams)
    } catch (e) {
      console.error('Failed to set chord-symbol playback:', e)
    }
  }

  // ───────────── Zoom and display modes ─────────────

  /** Syncs the zoom field and the +/- buttons to `tab`'s zoom. */
  private showZoom(tab: TabState): void {
    const [min, max] = zoomLimits(tab)
    this.toolbar.setZoom(tab.pageView.getZoom(), min, max)
    this.pageContainerEl.classList.toggle('fit-width', this.fitWidthZoom.get(tab) === tab.pageView.getZoom())
  }

  /**
   * Zooms `tab` so its page (or spread) spans the page area's full width.
   * The area's side padding goes while the tab stays at that zoom
   * (`.fit-width`) — fitting inside it left a visible margin either side.
   */
  private fitToWidth(tab: TabState): void {
    this.pageContainerEl.classList.add('fit-width')
    tab.pageView.setZoomToWidth(this.pageContainerEl.clientWidth)
    this.fitWidthZoom.set(tab, tab.pageView.getZoom())
    if (this.activeTab() === tab) this.showZoom(tab)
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
    return {
      width: this.pageContainerEl.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
      height: this.pageContainerEl.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom),
    }
  }

  private showDisplayModes(tab: TabState): void {
    this.toolbar.setDisplayModes({ ...displayMode(tab), wide: tab.kind === 'mscz' && tab.wideLayout })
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
      await this.rebuildMsczDisplay(active, book, scroll, { pageCount: active.pageView.pages, page: active.pageView.page, zoom: active.pageView.getZoom() })
    } else {
      this.playhead.detach() // its pane may be about to go
      await active.pageView.setMode(book, scroll)
      this.playhead.place(active, false) // back on whichever pane shows its page, without leaving the page being read
    }
    this.showDisplayModes(active)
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
    this.playhead.detach()

    await pageView.setScore(active.score, restore.pageCount)
    // setScore resets to page 0 / zoom 1 internally (see PageView.setScore) —
    // restore what the user actually had showing before the rebuild.
    // Zoom first: in scroll mode it sets the page footprints showPage scrolls to.
    if (restore.zoom === 'fit-width') {
      // A fit needs a rendered page to know its proportions, and a scroll
      // strip needs the final zoom before it can scroll to the page.
      await pageView.showPage(restore.page)
      this.fitToWidth(active)
    } else {
      pageView.setZoom(restore.zoom)
    }
    await pageView.showPage(restore.page)
    this.playhead.mountOn(active, pageView.page)
  }

  /**
   * Switches the active `.mscz` tab between its own page and the wide layout
   * (many measures per line, see `page_layout.rs`) at the width chosen in the
   * settings — or, already wide, re-flows it if that width has changed since.
   * The on/off choice is remembered for scores opened afterwards.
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
    if (tab?.kind !== 'mscz') return
    const aspect = loadWideAspect()
    if (tab.wideLayout === wide && (!wide || tab.wideAspect === aspect)) return
    this.beginLoading(tab.title)
    try {
      this.setLoadingStep('Re-flowing pages…')
      await this.releaseAudio(tab)
      let loaded: LoadedScore
      try {
        loaded = await loadEngineScore(tab.originalBytes, tab.format, wide ? aspect : null, isTracked(tab) ? tab.fileHash : null, fileTitle(tab.filename), (step) =>
          this.setLoadingStep(step),
        )
      } catch (e) {
        this.toolbar.setStatus(`Couldn't change the layout: ${errorMessage(e)}`)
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
          this.toolbar.setStatus(`Couldn't change the layout: ${errorMessage(e)}`)
          return
        }
      }

      const previous = tab.score
      tab.score = loaded.score
      tab.loadedBytes = loaded.loadedBytes
      tab.timeline = timeline
      if (tab.wideLayout !== wide) saveWideLayoutPref(wide)
      tab.wideLayout = wide
      tab.wideAspect = aspect

      // Book mode is meaningless on a wide page, so entering wide leaves it.
      await this.rebuildMsczDisplay(tab, wide ? false : tab.bookMode, tab.scrollMode, {
        pageCount: loaded.metadata.pages,
        page: 0,
        zoom: wide ? 'fit-width' : 1,
      })
      previous.destroy()
      // Playback still being prepared was for the old score (it drops its result): start over on this one.
      if (tab.preparingPlayback) tab.preparingPlayback = this.preparePlayback(tab)
      if (tab.selection) tab.selectionOverlay.setSelection(tab.selection)
      // Back to where the head is, which also flips to that measure's page in the new layout.
      await this.activateTab(tab)
    } finally {
      this.endLoading()
    }
  }

  /** Re-flows the active tab if it's on a wide page of a width the settings have since changed. */
  private followWideAspect(): void {
    this.queueLayoutChange(async () => {
      const tab = this.activeTab()
      if (tab?.kind === 'mscz' && tab.wideLayout && tab.wideAspect !== loadWideAspect()) await this.setWideLayoutForActiveTab(true)
    })
  }

  /** Runs `change` once every layout change queued before it is done (see `layoutQueue`). */
  private queueLayoutChange(change: () => Promise<void>): void {
    const run = this.layoutQueue.then(change)
    this.layoutQueue = run.catch((e) => console.error('Layout change failed:', e))
  }

  // ───────────── Markers ─────────────

  /** Picks up `tool`, or puts it down if it's already the active one. */
  private toggleMarkerTool(tool: MarkerTool): void {
    this.markerOverlay.setTool(this.markerOverlay.activeTool === tool ? null : tool)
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
          const { width, height } = msczPageSize(tab, click.page)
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
          const { width, height } = msczPageSize(tab, event.page)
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
}

/** A file name without its extension — the title of last resort. */
function fileTitle(filename: string): string {
  return filename.replace(/\.[^./\\]+$/, '')
}

/** `tab`'s zoom range — a score's SVG and a PDF's canvas have different limits. */
function zoomLimits(tab: TabState): [number, number] {
  return tab.kind === 'mscz' ? [MIN_ZOOM, MAX_ZOOM] : [PDF_MIN_ZOOM, PDF_MAX_ZOOM]
}
