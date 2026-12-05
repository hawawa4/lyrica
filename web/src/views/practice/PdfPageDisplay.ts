import { renderPdfPage, type PdfDocument } from '../../pdf-engine'
import { PAGE_RENDERED_EVENT } from '../../render/PageView'
import { spreadGap } from '../../render/BookPageView'
import { NearViewportObserver, CurrentPageTracker, preserveScrollRatio } from '../../render/scroll-utils'
import { CalibrationOverlay, type PointRange } from '../CalibrationOverlay'
import type { CalibrationPoint } from '../../types'
import type { PageNavigator } from './tab-state'

/** CSS px width of a page at 100% zoom — the same as `.mscz` pages (`PageView`'s `BASE_WIDTH_PX`). */
export const PDF_BASE_WIDTH = 700
export const PDF_ZOOM_STEP = 0.25
export const PDF_MIN_ZOOM = 0.5
export const PDF_MAX_ZOOM = 3

/** One page-stage: a rendered page's canvas plus its measure overlay. */
interface Pane {
  stage: HTMLDivElement
  overlay: CalibrationOverlay
  /** The page it shows. */
  page: number
}

export interface PdfDisplayCallbacks {
  /** `page` (the first of a two-page spread when `spread`) is now the one showing. */
  onPageChange(page: number, pages: number, spread: boolean): void
  onZoomChange(zoom: number): void
  /** The measure points changed (a scan, a rescan, a tempo change) — the one place to persist them from. */
  onPointsChange(points: CalibrationPoint[]): void
  /** A measure range was drag-selected on any page, or the selection cleared. */
  onSelect(range: PointRange | null): void
  /** A measure was clicked on any page (`extend`: with shift). */
  onSeek(pointIndex: number, extend: boolean): void
}

/**
 * A PDF tab's pages — the PDF counterpart of `PageView`/`BookPageView`/
 * `ScrollPageView`, with all three modes in one class: a single page, a
 * two-page book spread, or every page in one scrolling strip (vertical, or
 * horizontal with book mode on).
 *
 * Unlike `.mscz` SVGs, a PDF page is a canvas rendered at a given width, so
 * every zoom change re-renders (and scroll mode renders lazily, as pages near
 * the viewport).
 *
 * Every pane has its own `CalibrationOverlay` (drag-select and click-seek
 * work on any page), all showing the same measure points. The primary
 * pane's overlay, `measures`, owns them: change them only through it, and
 * the other panes follow (via its `onChange`).
 */
export class PdfPageDisplay implements PageNavigator {
  readonly el: HTMLDivElement
  /** The primary pane's overlay — the one owner of this PDF's measure points. */
  readonly measures: CalibrationOverlay
  private readonly primary: Pane
  /** Book mode's right page, or scroll mode's every page after the first. */
  private extras: Pane[] = []
  /** The page showing: the first of a book spread, or in scroll mode whichever is most in view. */
  private currentPage = 0
  private zoom = 1
  private book = false
  private scroll = false
  /** width/height of each page, read when scroll mode is first entered (placeholders need it before a page renders). */
  private aspects: number[] | null = null
  /** Scroll mode: the zoom each page was last rendered at — a page re-renders when this differs from the current zoom. */
  private readonly scrollRendered = new Map<number, number>()
  private scrollNear: NearViewportObserver | null = null
  private scrollTracker: CurrentPageTracker | null = null

  /** `scrollArea`: the scrolling page area this display is shown in (only while its tab is active). */
  constructor(
    private readonly doc: PdfDocument,
    private readonly scrollArea: HTMLElement,
    private readonly callbacks: PdfDisplayCallbacks,
  ) {
    this.el = document.createElement('div')
    this.el.style.position = 'relative'
    const stage = createStage()
    this.el.appendChild(stage)
    this.measures = new CalibrationOverlay(stage)
    this.wire(this.measures)
    this.measures.onChange((points) => {
      for (const pane of this.extras) pane.overlay.setPoints(points)
      this.callbacks.onPointsChange(points)
    })
    this.primary = { stage, overlay: this.measures, page: 0 }
  }

  get pages(): number {
    return this.doc.numPages
  }

  get page(): number {
    return this.currentPage
  }

  get bookMode(): boolean {
    return this.book
  }

  get scrollMode(): boolean {
    return this.scroll
  }

  /** The measure points, time-sorted — indices match `PointRange`s and seek indices. */
  get points(): CalibrationPoint[] {
    return this.measures.getPoints()
  }

  /** Replaces the measure points on every pane, without firing `onPointsChange`. */
  setPoints(points: CalibrationPoint[]): void {
    for (const pane of this.panes()) pane.overlay.setPoints(points)
  }

  /** Highlights `range` on every pane (`null` clears it), without firing `onSelect`. */
  setSelection(range: PointRange | null): void {
    for (const pane of this.panes()) pane.overlay.setSelection(range)
  }

  /** Marks point `index` as playing on the pane showing `page`, clearing it everywhere else; `null` clears it everywhere. */
  setPlayingIndex(page: number | null, index: number | null): void {
    for (const pane of this.panes()) pane.overlay.setPlayingIndex(pane.page === page ? index : null)
  }

  /** The stage showing `page`, or `null` if no pane does. */
  stageFor(page: number): HTMLElement | null {
    return this.panes().find((p) => p.page === page)?.stage ?? null
  }

  getZoom(): number {
    return this.zoom
  }

  setZoom(zoom: number): void {
    this.zoom = Math.min(PDF_MAX_ZOOM, Math.max(PDF_MIN_ZOOM, zoom))
    this.callbacks.onZoomChange(this.zoom)
    if (this.scroll) this.relayoutScroll()
    else void this.showPage(this.currentPage)
  }

  /** Fills `availableWidthPx` — half of it per page when two sit side by side (a book spread, less the gap between them, or the horizontal strip). */
  setZoomToWidth(availableWidthPx: number): void {
    const pageWidth = !this.book ? availableWidthPx : this.scroll ? availableWidthPx / 2 : (availableWidthPx - spreadGap(this.el)) / 2
    this.setZoom(pageWidth / PDF_BASE_WIDTH)
  }

  setZoomToHeight(availableHeightPx: number): void {
    const aspect = this.nativeAspect()
    if (aspect) this.setZoom(availableHeightPx / (PDF_BASE_WIDTH / aspect))
  }

  /**
   * Single page: shows exactly `index`. Book mode: the spread holding it
   * (pages 0&1, 2&3, ... — same rule as `BookPageView`), left blank on the
   * right past the last page. Scroll mode: scrolls it into view.
   *
   * Always re-renders, even the page already showing: pdf.js can leave a
   * canvas blank when a background render (the barline scan) lands while
   * the tab is hidden, so showing it again must repaint it.
   */
  async showPage(index: number): Promise<void> {
    if (index < 0 || index >= this.pages) return
    if (this.scroll) return this.showScrollPage(index)
    const spreadStart = this.book ? index - (index % 2) : index

    const turned = this.primary.page !== spreadStart
    this.currentPage = spreadStart
    this.primary.page = spreadStart
    await this.renderPane(this.primary, spreadStart, () => this.currentPage === spreadStart)
    if (this.currentPage !== spreadStart) return // navigated elsewhere while this render was in flight
    // A page turn starts reading at the new page's top-left, not wherever the previous one was scrolled to.
    if (turned && this.isShown()) {
      this.scrollArea.scrollTop = 0
      this.scrollArea.scrollLeft = 0
    }

    const right = this.book ? this.extras[0] : undefined
    if (right) {
      const rightPage = spreadStart + 1
      right.page = rightPage
      if (rightPage >= this.pages) {
        right.stage.querySelector('canvas')?.remove()
        setStagePage(right.stage, null)
      } else {
        await this.renderPane(right, rightPage, () => right.page === rightPage)
      }
    }
    this.announcePage()
  }

  /** Turns one page, or a whole spread in book mode. */
  next(): Promise<void> {
    return this.showPage(this.currentPage + this.step())
  }

  prev(): Promise<void> {
    return this.showPage(this.currentPage - this.step())
  }

  /**
   * Switches between a single page, a book spread, and the scroll strip
   * (vertical, or horizontal with `book`), staying on the current page. The
   * primary pane is reused; the others are rebuilt.
   */
  async setMode(book: boolean, scroll: boolean): Promise<void> {
    const currentPage = this.currentPage
    this.teardownExtras()
    this.book = book
    this.scroll = scroll
    this.el.classList.remove('scroll-spread', 'scroll-vertical', 'scroll-horizontal')
    this.el.classList.toggle('book-spread', book && !scroll)

    if (scroll) {
      await this.loadAspects()
      this.el.classList.add('scroll-spread', book ? 'scroll-horizontal' : 'scroll-vertical')
      this.primary.stage.classList.add('scroll-page')
      this.primary.page = 0
      this.measures.setPage(0)
      setStagePage(this.primary.stage, 0)
      this.primary.stage.querySelector('canvas')?.remove()
      for (let i = 1; i < this.pages; i++) {
        const pane = this.addPane('scroll-page')
        pane.page = i
        pane.overlay.setPage(i)
        setStagePage(pane.stage, i)
      }
      this.currentPage = Math.min(currentPage, this.pages - 1)
      this.sizeScrollPanes()
      this.observeScroll()
      await this.showScrollPage(this.currentPage)
      return
    }

    if (book) {
      this.primary.stage.classList.add('book-page')
      this.addPane('book-page', 'book-page-right').page = currentPage + 1
    }
    await this.showPage(currentPage)
  }

  destroy(): void {
    this.teardownExtras()
    this.measures.destroy()
  }

  private panes(): Pane[] {
    return [this.primary, ...this.extras]
  }

  private step(): number {
    return this.book && !this.scroll ? 2 : 1
  }

  /** Whether this display is the one in the page area (its tab is active). */
  private isShown(): boolean {
    return this.scrollArea.contains(this.el)
  }

  private announcePage(): void {
    this.callbacks.onPageChange(this.currentPage, this.pages, this.book && !this.scroll)
  }

  /** A new non-primary pane at the end of the display, showing the same points as every other. */
  private addPane(...classes: string[]): Pane {
    const stage = createStage()
    stage.classList.add(...classes)
    this.el.appendChild(stage)
    const overlay = new CalibrationOverlay(stage)
    overlay.setPoints(this.points)
    this.wire(overlay)
    const pane = { stage, overlay, page: -1 }
    this.extras.push(pane)
    return pane
  }

  private wire(overlay: CalibrationOverlay): void {
    overlay.onSelect((range) => this.callbacks.onSelect(range))
    overlay.onSeek((pointIndex, extend) => this.callbacks.onSeek(pointIndex, extend))
  }

  /** Removes every pane but the primary one, and any scroll-mode observers and sizing. */
  private teardownExtras(): void {
    this.scrollNear?.disconnect()
    this.scrollTracker?.disconnect()
    this.scrollNear = null
    this.scrollTracker = null
    this.scrollRendered.clear()
    for (const pane of this.extras) {
      pane.overlay.destroy()
      pane.stage.remove()
    }
    this.extras = []
    this.primary.stage.classList.remove('book-page', 'scroll-page')
    this.primary.stage.style.width = ''
    this.primary.stage.style.height = ''
  }

  /**
   * Renders page `index` into `pane`, unless `stillCurrent()` says the user
   * moved on while it rendered. Replaces only the `<canvas>`: the overlay's
   * layers live in the same stage (to stay sized exactly to the canvas).
   */
  private async renderPane(pane: Pane, index: number, stillCurrent: () => boolean): Promise<void> {
    const canvas = await renderPdfPage(this.doc, index + 1, PDF_BASE_WIDTH * this.zoom)
    if (!stillCurrent()) return
    pane.stage.querySelector('canvas')?.remove()
    pane.stage.insertBefore(canvas, pane.stage.firstChild)
    pane.overlay.setPage(index)
    setStagePage(pane.stage, index)
  }

  /**
   * The page's width/height. A PDF canvas has no live viewBox like an SVG,
   * so it's backed out of the mounted canvas's pixel size (which also bakes
   * in devicePixelRatio, cancelling out of the ratio).
   */
  private nativeAspect(): number | null {
    const canvas = this.primary.stage.querySelector('canvas')
    if (!canvas || canvas.width <= 0 || canvas.height <= 0) return this.aspects?.[0] ?? null
    return canvas.width / canvas.height
  }

  private async loadAspects(): Promise<void> {
    if (this.aspects) return
    const aspects: number[] = []
    for (let i = 1; i <= this.pages; i++) {
      const viewport = (await this.doc.getPage(i)).getViewport({ scale: 1 })
      aspects.push(viewport.width / viewport.height)
    }
    this.aspects = aspects
  }

  /** Scroll mode's `showPage`: scrolls to the page (its placeholder is already the right size) and makes sure it's rendered. */
  private async showScrollPage(index: number): Promise<void> {
    this.currentPage = index
    this.scrollTracker?.setCurrent(index)
    this.panes()[index]?.stage.scrollIntoView({ block: 'start', inline: 'start' })
    this.announcePage()
    await this.renderScrollPane(index)
  }

  /** Renders scroll-mode page `index` at the current zoom unless it already is. */
  private async renderScrollPane(index: number): Promise<void> {
    const pane = this.panes()[index]
    if (!pane || !this.scroll) return
    const zoom = this.zoom
    if (this.scrollRendered.get(index) === zoom) return
    this.scrollRendered.set(index, zoom)
    try {
      const canvas = await renderPdfPage(this.doc, index + 1, PDF_BASE_WIDTH * zoom)
      if (!this.scroll || this.scrollRendered.get(index) !== zoom) return // mode or zoom changed mid-render
      pane.stage.querySelector('canvas')?.remove()
      pane.stage.insertBefore(canvas, pane.stage.firstChild)
    } catch (e) {
      this.scrollRendered.delete(index)
      console.error(`Failed to render page ${index + 1}:`, e)
    }
  }

  /** Sizes every scroll-mode pane to its page's footprint at the current zoom, so unrendered pages reserve the right room. */
  private sizeScrollPanes(): void {
    const width = PDF_BASE_WIDTH * this.zoom
    this.panes().forEach((pane, i) => {
      const aspect = this.aspects?.[i] ?? this.aspects?.[0] ?? 0.77
      pane.stage.style.width = `${width}px`
      pane.stage.style.height = `${width / aspect}px`
    })
  }

  /** Zoom change in scroll mode: resize all placeholders, keep the reading position, and re-render whatever is near the viewport. */
  private relayoutScroll(): void {
    preserveScrollRatio(this.scrollArea, () => this.sizeScrollPanes())
    this.observeScroll()
  }

  /** (Re)starts the near-viewport render observer and the current-page tracker over the scroll strip. */
  private observeScroll(): void {
    this.scrollNear?.disconnect()
    this.scrollTracker?.disconnect()
    const near = new NearViewportObserver(this.scrollArea, (i) => void this.renderScrollPane(i))
    const tracker = new CurrentPageTracker(this.scrollArea, (i) => {
      this.currentPage = i
      this.announcePage()
    })
    tracker.setCurrent(this.currentPage)
    this.panes().forEach((pane, i) => {
      near.observe(pane.stage, i)
      tracker.observe(pane.stage, i)
    })
    this.scrollNear = near
    this.scrollTracker = tracker
  }
}

/**
 * An empty page-stage. It shrink-wraps to its canvas (`inline-block`): the
 * overlay positions its dots as fractions of the stage's box, so any extra
 * width would push every dot off target. Holds the theme's raster overlay
 * (see theme.css's `.raster-overlay`), kept right after the canvas so it
 * tints the page but sits under the measure layers.
 */
function createStage(): HTMLDivElement {
  const stage = document.createElement('div')
  stage.className = 'page-stage'
  stage.style.position = 'relative'
  stage.style.display = 'inline-block'
  const rasterOverlay = document.createElement('div')
  rasterOverlay.className = 'raster-overlay'
  stage.appendChild(rasterOverlay)
  return stage
}

/** Records which page a stage shows (`null`: none) and announces it — the PDF twin of what `PageView.setContent` does for `.mscz` stages. */
function setStagePage(stage: HTMLElement, page: number | null): void {
  if (page === null) delete stage.dataset.page
  else stage.dataset.page = String(page)
  stage.dispatchEvent(new CustomEvent(PAGE_RENDERED_EVENT, { bubbles: true }))
}
