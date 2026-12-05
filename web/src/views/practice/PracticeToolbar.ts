import { isTauri, setMetronomeVolume } from '../../api-client'
import { icon } from '../../icons'
import { setPressed } from '../../dom'
import { loadMetronomeVolume, saveMetronomeVolume } from '../../prefs'
import { applyTheme, THEME_ICONS, THEME_LABELS, type Theme } from '../../theme'
import type { KnowledgeLevel } from '../../types'
import { RatingStars } from '../RatingStars'
import type { MarkerTool } from '../MarkerOverlay'
import type { StaffMode } from './timing'
import type { TransportState } from './tab-state'

/** What the toolbar's controls ask for — the practice view carries them out. */
export interface ToolbarActions {
  /** Browser only (the desktop opens files from the library): a file picked with "Open file". */
  openFile(file: File): void
  toggleZen(): void
  playPause(): void
  stop(): void
  setSpeed(speed: number): void
  setStaffMode(mode: StaffMode): void
  toggleChords(): void
  toggleMetronome(): void
  /** The BPM/beats fields were edited (raw values — the receiver validates them). */
  setPdfTempo(bpm: number, beats: number): void
  prevPage(): void
  nextPage(): void
  /** "Go to measure": a 0-based printed measure. */
  goToMeasure(measureIndex: number): void
  zoomBy(direction: 1 | -1): void
  setZoom(zoom: number): void
  fitWidth(): void
  fitHeight(): void
  toggleBookMode(): void
  toggleScrollMode(): void
  toggleWideLayout(): void
  toggleMarkerTool(tool: MarkerTool): void
  togglePin(): void
  setRating(level: KnowledgeLevel | null): void
}

const STAFF_MODES: { mode: StaffMode; label: string; title: string }[] = [
  { mode: 'both', label: 'Both', title: 'Play both staves' },
  { mode: 'upper', label: 'Upper', title: 'Play only the upper staff (right hand) — the lower one is silent' },
  { mode: 'lower', label: 'Lower', title: 'Play only the lower staff (left hand) — the upper one is silent' },
]

/**
 * The practice view's two-row toolbar: the app bar (title, rating/pin,
 * status chips, zen, theme) and the control bar (transport, page nav, zoom
 * and display modes, marker tools — hidden while no file is open).
 *
 * Owns the markup and every control's element, and the purely local
 * behaviour (the theme switch, metronome volume, typing a zoom or tempo).
 * Everything else goes out through `ToolbarActions`, and comes back in
 * through the `set*`/`show*` methods — the toolbar keeps no practice state
 * of its own.
 */
export class PracticeToolbar {
  readonly el: HTMLElement
  private readonly fileInput: HTMLInputElement
  private readonly titleEl: HTMLSpanElement
  private readonly ratingMountEl: HTMLSpanElement
  private readonly ratingStars = new RatingStars()
  private readonly pinBtn: HTMLButtonElement
  private readonly selectionChip: HTMLSpanElement
  private readonly loopChip: HTMLSpanElement
  private readonly measuresChip: HTMLSpanElement
  private readonly playbackChip: HTMLSpanElement
  /** Errors and warnings only — a chip that hides itself when empty, dismissed by a click. */
  private readonly statusChip: HTMLSpanElement
  private readonly controlbarEl: HTMLDivElement
  private readonly transportEl: HTMLDivElement
  private readonly playBtn: HTMLButtonElement
  private readonly stopBtn: HTMLButtonElement
  private readonly speedButtons = new Map<number, HTMLButtonElement>()
  private readonly staffGroupEl: HTMLDivElement
  private readonly staffButtons = new Map<StaffMode, HTMLButtonElement>()
  private readonly chordGroupEl: HTMLDivElement
  private readonly chordBtn: HTMLButtonElement
  private readonly metronomeBtn: HTMLButtonElement
  private readonly pdfTempoGroupEl: HTMLDivElement
  private readonly bpmInput: HTMLInputElement
  private readonly beatsInput: HTMLInputElement
  private readonly navEl: HTMLDivElement
  private readonly pageIndicatorEl: HTMLSpanElement
  private readonly prevBtn: HTMLButtonElement
  private readonly nextBtn: HTMLButtonElement
  private readonly zoomGroupEl: HTMLDivElement
  private readonly zoomField: HTMLInputElement
  private readonly zoomOutBtn: HTMLButtonElement
  private readonly zoomInBtn: HTMLButtonElement
  private readonly bookModeBtn: HTMLButtonElement
  private readonly scrollModeBtn: HTMLButtonElement
  private readonly wideLayoutBtn: HTMLButtonElement
  private readonly markerToolsEl: HTMLDivElement
  private readonly textToolBtn: HTMLButtonElement
  private readonly fingeringToolBtn: HTMLButtonElement
  /** What the zoom and tempo fields last showed — restored when an edit is abandoned (Escape, or an unreadable value). */
  private shownZoom = 1
  private shownTempo = { bpm: 0, beats: 0 }

  constructor(actions: ToolbarActions) {
    this.el = document.createElement('header')
    this.el.className = 'toolbar'
    this.el.innerHTML = `
      <div class="appbar">
        <button id="back-to-library-btn" class="tool-btn" hidden title="Back to library">${icon('arrow_back', 18)}<span>Library</span></button>
        <button id="open-file-btn" class="tool-btn" hidden title="Open a .mscz, MusicXML or .pdf file">${icon('folder_open', 18)}<span>Open file</span></button>
        <input id="file-input" type="file" accept=".mscz,.mscx,.musicxml,.mxl,.xml,.pdf" hidden />
        <div class="appbar-title">
          <span id="piece-title" class="piece-title"></span>
          <span id="rating-mount" class="rating-mount" hidden></span>
        </div>
        <div class="appbar-status">
          <span id="selection-status" class="chip"></span>
          <span id="loop-status" class="chip chip-loop"></span>
          <span id="calibration-status" class="chip chip-info"></span>
          <span id="playback-status" class="chip chip-info" title="The score can be read meanwhile; Play becomes available when this is done"></span>
          <span id="status" class="chip chip-notice" role="status" title="Click to dismiss"></span>
        </div>
        <div class="appbar-actions">
          <button id="zen-btn" class="icon-btn" title="Zen mode: hide everything but the sheet (F)" aria-label="Zen mode">${icon('fullscreen')}</button>
          <div id="theme-switch" class="tool-group theme-switch" role="radiogroup" aria-label="Theme"></div>
        </div>
      </div>

      <div id="controlbar" class="controlbar" hidden>
        <div id="transport" class="transport" hidden>
          <button id="play-btn" class="play-btn primary" disabled title="Play (Space)" aria-label="Play">${icon('play', 26)}</button>
          <div class="tool-group">
            <button id="stop-btn" class="icon-btn" disabled title="Stop (Esc)" aria-label="Stop">${icon('stop')}</button>
            <span class="tool-sep"></span>
            <button class="seg-btn" data-speed="0.5" disabled title="Half speed">0.5&times;</button>
            <button class="seg-btn" data-speed="0.75" disabled title="Three-quarter speed">0.75&times;</button>
            <button class="seg-btn" data-speed="1" disabled title="Full speed">1&times;</button>
          </div>
          <div id="staff-group" class="tool-group" role="group" aria-label="Staves to play" hidden>
            <span class="tool-caption">Staff</span>
          </div>
          <div id="chord-group" class="tool-group" role="group" aria-label="Chord symbols" hidden>
            <button id="chord-btn" class="icon-btn" type="button" aria-pressed="false" aria-label="Play chord symbols">${icon('chords')}</button>
          </div>
          <div class="tool-group">
            <button id="metronome-btn" class="icon-btn metronome-btn" disabled aria-pressed="false" title="Metronome (M)" aria-label="Metronome">${icon('metronome')}</button>
            <input id="metronome-volume" type="range" min="0" max="100" step="1" class="metronome-volume" title="Metronome volume" aria-label="Metronome volume" />
          </div>
          <div id="pdf-tempo-group" class="tool-group" role="group" aria-label="Tempo" hidden>
            <span class="tool-caption">BPM</span>
            <input id="pdf-bpm" class="tempo-input" type="number" inputmode="numeric" min="20" max="400" step="1" aria-label="Tempo in beats per minute" />
            <span class="tool-sep"></span>
            <span class="tool-caption">Beats</span>
            <input id="pdf-beats" class="tempo-input" type="number" inputmode="numeric" min="1" max="16" step="1" aria-label="Beats per measure" />
          </div>
        </div>

        <div id="nav" class="tool-group" hidden>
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

        <div id="zoom-group" class="tool-group zoom-control" hidden>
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

        <div id="marker-tools" class="tool-group" role="group" aria-label="Markers" hidden>
          <button id="text-tool-btn" class="icon-btn marker-tool-btn" title="Text marker: click a measure to write a note above it (T)" aria-label="Text marker">${icon('text', 20)}</button>
          <button id="fingering-tool-btn" class="icon-btn marker-tool-btn" title="Fingering: click where the numbers go, then type digits 1-5 (G)" aria-label="Fingering marker">${icon('fingering', 22)}</button>
        </div>
      </div>
    `
    const q = <T extends Element>(selector: string): T => this.el.querySelector<T>(selector)!
    const onClick = (selector: string, handler: () => void): void => q(selector).addEventListener('click', handler)

    this.fileInput = q('#file-input')
    this.titleEl = q('#piece-title')
    this.ratingMountEl = q('#rating-mount')
    this.selectionChip = q('#selection-status')
    this.loopChip = q('#loop-status')
    this.measuresChip = q('#calibration-status')
    this.playbackChip = q('#playback-status')
    this.statusChip = q('#status')
    this.controlbarEl = q('#controlbar')
    this.transportEl = q('#transport')
    this.playBtn = q('#play-btn')
    this.stopBtn = q('#stop-btn')
    this.staffGroupEl = q('#staff-group')
    this.chordGroupEl = q('#chord-group')
    this.chordBtn = q('#chord-btn')
    this.metronomeBtn = q('#metronome-btn')
    this.pdfTempoGroupEl = q('#pdf-tempo-group')
    this.bpmInput = q('#pdf-bpm')
    this.beatsInput = q('#pdf-beats')
    this.navEl = q('#nav')
    this.pageIndicatorEl = q('#page-indicator')
    this.prevBtn = q('#prev-page')
    this.nextBtn = q('#next-page')
    this.zoomGroupEl = q('#zoom-group')
    this.zoomField = q('#zoom-indicator')
    this.zoomOutBtn = q('#zoom-out')
    this.zoomInBtn = q('#zoom-in')
    this.bookModeBtn = q('#book-mode-btn')
    this.scrollModeBtn = q('#scroll-mode-btn')
    this.wideLayoutBtn = q('#wide-layout-btn')
    this.markerToolsEl = q('#marker-tools')
    this.textToolBtn = q('#text-tool-btn')
    this.fingeringToolBtn = q('#fingering-tool-btn')

    // ---- app bar
    const goToLibrary = q<HTMLButtonElement>('#back-to-library-btn')
    const openFile = q<HTMLButtonElement>('#open-file-btn')
    if (isTauri()) {
      // The desktop opens files from the library (or by drag-drop): `<input type="file">` never exposes a
      // file's path, so a file opened through it couldn't be reopened from the recent list or a session.
      goToLibrary.hidden = false
      goToLibrary.addEventListener('click', () => (location.hash = '#/library'))
    } else {
      openFile.hidden = false
      openFile.addEventListener('click', () => this.pickFile())
      this.fileInput.addEventListener('change', () => {
        const file = this.fileInput.files?.[0]
        if (file) actions.openFile(file)
        this.fileInput.value = '' // picking the same file again still fires `change`
      })
    }
    this.ratingMountEl.appendChild(this.ratingStars.el)
    this.ratingStars.onChange((level) => actions.setRating(level))
    this.pinBtn = document.createElement('button')
    this.pinBtn.type = 'button'
    this.pinBtn.className = 'icon-btn pin-btn'
    this.pinBtn.innerHTML = icon('push_pin', 18)
    this.pinBtn.hidden = true
    this.pinBtn.addEventListener('click', () => actions.togglePin())
    this.ratingMountEl.appendChild(this.pinBtn)
    this.statusChip.addEventListener('click', () => this.setStatus(''))
    onClick('#zen-btn', () => actions.toggleZen())
    this.buildThemeSwitch(q('#theme-switch'))

    // ---- transport
    this.playBtn.addEventListener('click', () => actions.playPause())
    this.stopBtn.addEventListener('click', () => actions.stop())
    for (const btn of this.el.querySelectorAll<HTMLButtonElement>('[data-speed]')) {
      const speed = Number(btn.dataset.speed)
      this.speedButtons.set(speed, btn)
      btn.addEventListener('click', () => actions.setSpeed(speed))
    }
    this.setSpeed(1)
    for (const { mode, label, title } of STAFF_MODES) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'seg-btn'
      btn.textContent = label
      btn.title = title
      btn.addEventListener('click', () => actions.setStaffMode(mode))
      this.staffButtons.set(mode, btn)
      this.staffGroupEl.appendChild(btn)
    }
    this.chordBtn.addEventListener('click', () => actions.toggleChords())
    this.metronomeBtn.addEventListener('click', () => actions.toggleMetronome())
    const volume = q<HTMLInputElement>('#metronome-volume')
    volume.value = String(Math.round(loadMetronomeVolume() * 100))
    volume.addEventListener('input', () => {
      saveMetronomeVolume(Number(volume.value) / 100)
      void setMetronomeVolume(Number(volume.value) / 100)
    })
    if (isTauri()) void setMetronomeVolume(loadMetronomeVolume())
    for (const input of [this.bpmInput, this.beatsInput]) {
      input.addEventListener('change', () => actions.setPdfTempo(Number(this.bpmInput.value), Number(this.beatsInput.value)))
      this.onFieldKeys(input, () => input.blur(), () => this.setPdfTempo(this.shownTempo.bpm, this.shownTempo.beats))
    }

    // ---- page navigation
    onClick('#prev-page', () => actions.prevPage())
    onClick('#next-page', () => actions.nextPage())
    const gotoInput = q<HTMLInputElement>('#goto-measure-input')
    const goToMeasure = (): void => {
      const measure = Number(gotoInput.value) // 1-based, like the number a musician calls out
      if (Number.isFinite(measure) && measure >= 1) actions.goToMeasure(Math.floor(measure) - 1)
    }
    onClick('#goto-measure-btn', goToMeasure)
    gotoInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') goToMeasure()
    })

    // ---- zoom and display modes
    onClick('#zoom-out', () => actions.zoomBy(-1))
    onClick('#zoom-in', () => actions.zoomBy(1))
    onClick('#fit-width-btn', () => actions.fitWidth())
    onClick('#fit-height-btn', () => actions.fitHeight())
    onClick('#zoom-reset-btn', () => actions.setZoom(1))
    const commitTypedZoom = (): void => {
      const percent = parseFloat(this.zoomField.value.replace('%', '').trim())
      if (Number.isFinite(percent) && percent > 0) actions.setZoom(percent / 100)
      else this.showZoomValue(this.shownZoom)
    }
    this.zoomField.addEventListener('focus', () => this.zoomField.select())
    this.zoomField.addEventListener('blur', commitTypedZoom)
    this.onFieldKeys(this.zoomField, () => this.zoomField.blur(), () => this.showZoomValue(this.shownZoom))
    onClick('#book-mode-btn', () => actions.toggleBookMode())
    onClick('#scroll-mode-btn', () => actions.toggleScrollMode())
    onClick('#wide-layout-btn', () => actions.toggleWideLayout())

    // ---- markers
    this.textToolBtn.addEventListener('click', () => actions.toggleMarkerTool('text'))
    this.fingeringToolBtn.addEventListener('click', () => actions.toggleMarkerTool('fingering'))
  }

  /** Opens the browser's file picker (browser only — see `ToolbarActions.openFile`). */
  pickFile(): void {
    this.fileInput.click()
  }

  // ───────────── App bar ─────────────

  setTitle(title: string): void {
    this.titleEl.textContent = title
    this.titleEl.title = title
  }

  /** An error or warning for the user (`''` clears it). */
  setStatus(text: string): void {
    this.statusChip.textContent = text
  }

  setSelectionText(text: string): void {
    this.selectionChip.textContent = text
  }

  setLoopText(text: string): void {
    this.loopChip.textContent = text
  }

  /** A PDF's measure-detection progress or result. */
  setMeasuresText(text: string): void {
    this.measuresChip.textContent = text
  }

  /** A score's playback still being prepared in the background (see `PracticeView.preparePlayback`) — empty once it's ready. */
  setPlaybackText(text: string): void {
    this.playbackChip.textContent = text
  }

  get measuresText(): string {
    return this.measuresChip.textContent ?? ''
  }

  /** Shows the rating stars (and the pin, if `pinnable`) for a file that can be rated, or hides both. */
  showRating(visible: boolean): void {
    this.ratingMountEl.hidden = !visible
    if (!visible) this.pinBtn.hidden = true
  }

  setRating(level: KnowledgeLevel | null): void {
    this.ratingStars.setLevel(level)
  }

  /** `null` hides the pin (a file with no path on disk can't be pinned). */
  setPinned(pinned: boolean | null): void {
    this.pinBtn.hidden = pinned === null
    if (pinned === null) return
    this.pinBtn.classList.toggle('pinned', pinned)
    this.pinBtn.setAttribute('aria-pressed', String(pinned))
    this.pinBtn.title = pinned ? 'Unpin from the library' : 'Pin to the top of the library'
    this.pinBtn.setAttribute('aria-label', this.pinBtn.title)
  }

  get pinned(): boolean {
    return this.pinBtn.classList.contains('pinned')
  }

  // ───────────── Control bar ─────────────

  /**
   * Shows the control bar for a tab of `kind` — or, for `null` (nothing
   * open), hides it and clears every chip and the title.
   */
  showFor(kind: 'mscz' | 'pdf' | null): void {
    this.controlbarEl.hidden = kind === null
    this.transportEl.hidden = kind === null
    this.zoomGroupEl.hidden = kind === null
    this.pdfTempoGroupEl.hidden = kind !== 'pdf'
    // Re-flowing the page is a .mscz thing (a PDF's pages are fixed), and needs the desktop shell's Rust side.
    this.wideLayoutBtn.hidden = kind !== 'mscz' || !isTauri()
    this.setStatus('')
    this.setMeasuresText('')
    this.setPlaybackText('')
    if (kind !== null) return
    this.setTitle('')
    this.setSelectionText('')
    this.setLoopText('')
    this.showRating(false)
    this.navEl.hidden = true
    this.setMarkerToolsAvailable(false)
    this.setTransport('stopped', false)
    this.setStaffControls(false, 'both')
    this.setChordControls(false, false)
  }

  /** The Play/Pause button's look and the transport buttons' availability (`hasAudio`: there's anything to play). */
  setTransport(state: TransportState, hasAudio: boolean): void {
    const label = state === 'playing' ? 'Pause' : state === 'paused' ? 'Resume' : 'Play'
    this.playBtn.disabled = !hasAudio
    this.playBtn.innerHTML = icon(state === 'playing' ? 'pause' : 'play', 26)
    this.playBtn.title = `${label} (Space)`
    this.playBtn.setAttribute('aria-label', label)
    this.stopBtn.disabled = !hasAudio || state === 'stopped'
    for (const btn of this.speedButtons.values()) btn.disabled = !hasAudio
    this.metronomeBtn.disabled = !hasAudio
  }

  setSpeed(speed: number): void {
    for (const [value, btn] of this.speedButtons) setPressed(btn, value === speed)
  }

  setMetronome(on: boolean): void {
    setPressed(this.metronomeBtn, on)
    this.metronomeBtn.title = on ? 'Metronome on (M)' : 'Metronome off (M)'
  }

  /** Whether the metronome can be toggled now (something is loaded to play). */
  get metronomeAvailable(): boolean {
    return !this.metronomeBtn.disabled
  }

  /** The staff selector, shown only when there's a choice (a part with two staves). */
  setStaffControls(selectable: boolean, mode: StaffMode): void {
    this.staffGroupEl.hidden = !selectable
    for (const [value, btn] of this.staffButtons) setPressed(btn, selectable && value === mode)
  }

  /** The chord-symbol toggle, shown only for a score with chord symbols. */
  setChordControls(available: boolean, on: boolean): void {
    this.chordGroupEl.hidden = !available
    setPressed(this.chordBtn, available && on)
    this.chordBtn.title = on
      ? 'Chord symbols are playing — click to mute them (the symbols stay on the page)'
      : 'Chord symbols are silent — click to play them as chords'
  }

  setPdfTempo(bpm: number, beats: number): void {
    this.shownTempo = { bpm, beats }
    this.bpmInput.value = String(Math.round(bpm))
    this.beatsInput.value = String(beats)
  }

  /** "Page 3 / 18" (or "Pages 3-4 / 18" for a two-page `spread`) and the prev/next buttons. */
  setPage(page: number, pages: number, spread: boolean): void {
    this.navEl.hidden = pages <= 1
    this.pageIndicatorEl.textContent = spread ? `Pages ${page + 1}-${Math.min(page + 2, pages)} / ${pages}` : `Page ${page + 1} / ${pages}`
    this.prevBtn.disabled = page <= 0
    this.nextBtn.disabled = page >= pages - (spread ? 2 : 1)
  }

  /** The zoom field and the +/- buttons, for a display whose zoom runs `min`-`max`. */
  setZoom(zoom: number, min: number, max: number): void {
    this.shownZoom = zoom
    this.showZoomValue(zoom)
    this.zoomOutBtn.disabled = zoom <= min
    this.zoomInBtn.disabled = zoom >= max
  }

  /** The display-mode toggles. Book mode is unavailable on a wide layout (two wide pages side by side make no sense). */
  setDisplayModes(modes: { book: boolean; scroll: boolean; wide: boolean }): void {
    setPressed(this.bookModeBtn, modes.book)
    setPressed(this.scrollModeBtn, modes.scroll)
    setPressed(this.wideLayoutBtn, modes.wide)
    this.bookModeBtn.disabled = modes.wide
    this.bookModeBtn.title = modes.wide ? 'Book mode is unavailable in the wide layout' : 'Book mode: show two pages side by side'
  }

  setMarkerToolsAvailable(available: boolean): void {
    this.markerToolsEl.hidden = !available
  }

  setMarkerTool(tool: MarkerTool | null): void {
    setPressed(this.textToolBtn, tool === 'text')
    setPressed(this.fingeringToolBtn, tool === 'fingering')
  }

  private showZoomValue(zoom: number): void {
    this.zoomField.value = `${Math.round(zoom * 100)}%`
  }

  /** Enter commits a field, Escape abandons the edit — and no key typed into it reaches the window-level shortcuts (digits, arrows, Space). */
  private onFieldKeys(input: HTMLInputElement, commit: () => void, abandon: () => void): void {
    input.addEventListener('keydown', (e) => {
      e.stopPropagation()
      if (e.key === 'Enter') commit()
      else if (e.key === 'Escape') {
        abandon()
        input.blur()
      }
    })
  }

  /** Three icon buttons, exactly one pressed (radio semantics). */
  private buildThemeSwitch(container: HTMLElement): void {
    const buttons = new Map<Theme, HTMLButtonElement>()
    const sync = (): void => {
      const current = document.documentElement.getAttribute('data-theme') ?? 'light'
      for (const [theme, btn] of buttons) {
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
        sync()
      })
      buttons.set(theme, btn)
      container.appendChild(btn)
    }
    sync()
  }
}
