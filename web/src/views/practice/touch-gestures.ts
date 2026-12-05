import type { PageNavigator } from './tab-state'
import { anchorIn, anchorScrollDelta, pinchTranslate, pinchZoom, swipeOffset, swipeOutcome, type Box, type Point } from './gesture-math'

/** Finger travel (px) before a touch counts as a drag rather than a tap or a long press. */
const TOUCH_SLOP_PX = 10
/** Holding a finger still this long (ms) starts a measure selection drag — shorter than Android's own long press (~500ms), so it wins over the context menu. */
const LONG_PRESS_MS = 400
/** Page slide-out/slide-in duration of a swipe page turn (ms). */
const TURN_MS = 180
/** Snap-back duration of a swipe that didn't turn the page (ms). */
const SNAP_MS = 160
/** How far back (ms) the release velocity of a swipe is measured over. */
const VELOCITY_WINDOW_MS = 100
/** Longest wait (ms) for a committed pinch zoom to reach the layout — a PDF page re-renders its canvas first. */
const ZOOM_SETTLE_TIMEOUT_MS = 2000

/** The active tab's pages, as the gestures see them. */
export interface GestureTarget {
  /** The element holding the tab's pages (its `pageContainer`) — moved and scaled while a gesture previews. */
  content: HTMLElement
  nav: PageNavigator
  minZoom: number
  maxZoom: number
  /** Pages one swipe turns: 1, 2 for a book spread, 0 in scroll mode — where the strip just scrolls natively, so there's no swipe. */
  pageStep: number
}

type Gesture =
  | { kind: 'idle' }
  /** One finger down, not yet moved past the slop: a tap, the start of a swipe or pan, or a long press. */
  | { kind: 'pending'; start: Point; timer: number }
  /** The browser is scrolling this touch natively; we just wait for it to end. */
  | { kind: 'native' }
  /** A horizontal swipe we own: the pages follow the finger, and turn on release. */
  | { kind: 'swipe'; target: GestureTarget; start: Point; samples: { t: number; x: number }[]; canPrev: boolean; canNext: boolean }
  /** A long press turned into a drag, replayed to the page's overlays as a mouse drag. */
  | { kind: 'press-drag'; last: Point }
  | {
      kind: 'pinch'
      target: GestureTarget
      startZoom: number
      startDistance: number
      /** `content`'s untransformed box at the pinch's start, and the scroll offset it was measured at. */
      layout: Box
      scroll: Point
      /** The point of the pages under the fingers at the start, as fractions of `layout`. */
      anchor: Point
      zoom: number
      focal: Point
    }
  /** The gesture is over (or was never ours) but fingers are still down — wait for them all to lift. */
  | { kind: 'done' }

/**
 * Touch gestures on the page area — what makes the sheet feel like a
 * tablet reader rather than a desktop window:
 *
 * - **Swipe** left/right turns the page (a whole spread in book mode), with
 *   the pages following the finger and sliding over. Only when the pages
 *   can't scroll further that way: zoomed in, a swipe pans to the page's
 *   edge first, like a PDF reader. Scroll mode has no swipe — the strip
 *   scrolls natively.
 * - **Pinch** zooms around the fingers, any display mode. It previews as a
 *   CSS transform and commits one `setZoom` on release (a PDF page
 *   re-renders its canvas on every zoom).
 * - **Long press then drag** selects measures to loop — on touch, a plain
 *   drag scrolls, so this is touch's stand-in for a mouse drag. It's
 *   replayed as mouse events, so `SelectionOverlay`, `CalibrationOverlay`
 *   and `MarkerOverlay` (moving a marker) handle it with their mouse code.
 * - **Tap** isn't handled here: the browser's compatibility mouse events
 *   already make it a click (seek, place a marker).
 *
 * `.page-area`'s `touch-action: pan-x pan-y` keeps the browser's own pinch
 * zoom out of the way; one-finger panning stays native (with momentum).
 * Mouse input never reaches any of this.
 *
 * A touch's move/end events go to the element it started on, even after
 * that element leaves the document — and pages re-render under a resting
 * finger (playback turning the page, a PDF canvas re-rendering), so the
 * events then never bubble up to the page area. They're listened for on
 * that element itself (`track`); and a new first finger always starts a
 * fresh gesture, so a lost end can't leave one half-finished (which used to
 * swallow every later tap).
 */
export class TouchGestures {
  private gesture: Gesture = { kind: 'idle' }
  /** A page-turn or snap-back animation is running — new touches wait for it. */
  private animating = false
  /** The elements the current touches started on, each listened to for its touch's move/end — see the class docs. */
  private readonly tracked = new Set<EventTarget>()

  constructor(
    private readonly scroller: HTMLElement,
    private readonly target: () => GestureTarget | null,
  ) {
    scroller.addEventListener('touchstart', this.onTouchStart, { passive: true })
    // A long press would otherwise also open the WebView's context menu.
    scroller.addEventListener('contextmenu', (e) => {
      if (this.gesture.kind !== 'idle') e.preventDefault()
    })
  }

  private onTouchStart = (e: TouchEvent): void => {
    if (e.touches.length === 1) this.abandon() // a new first finger: whatever came before is over, even if its end never arrived
    this.track(e.target)
    const g = this.gesture
    if (this.animating) {
      this.gesture = { kind: 'done' }
      return
    }
    if (e.touches.length === 1 && g.kind === 'idle') {
      const start = pointOf(e.touches[0])
      this.gesture = { kind: 'pending', start, timer: window.setTimeout(() => this.startPressDrag(), LONG_PRESS_MS) }
      return
    }
    if (e.touches.length === 2 && (g.kind === 'pending' || g.kind === 'native' || g.kind === 'swipe')) {
      if (g.kind === 'pending') clearTimeout(g.timer)
      if (g.kind === 'swipe') clearTransform(g.target.content)
      this.startPinch(e.touches[0], e.touches[1])
    }
  }

  private onTouchMove = (e: TouchEvent): void => {
    const g = this.gesture
    switch (g.kind) {
      case 'pending': {
        const p = pointOf(e.touches[0])
        const dx = p.x - g.start.x
        const dy = p.y - g.start.y
        if (Math.hypot(dx, dy) < TOUCH_SLOP_PX) return
        clearTimeout(g.timer)
        const target = this.target()
        if (target && e.cancelable && Math.abs(dx) > Math.abs(dy) && this.claimsSwipe(target, dx)) {
          e.preventDefault()
          const page = target.nav.page
          this.gesture = {
            kind: 'swipe',
            target,
            start: g.start,
            samples: [{ t: e.timeStamp, x: p.x }],
            canPrev: page > 0,
            canNext: page + target.pageStep < target.nav.pages,
          }
          target.content.style.transition = 'none'
          this.moveSwipe(p.x)
        } else {
          this.gesture = { kind: 'native' }
        }
        return
      }
      case 'swipe': {
        if (e.cancelable) e.preventDefault()
        const x = e.touches[0].clientX
        g.samples.push({ t: e.timeStamp, x })
        while (g.samples.length > 2 && e.timeStamp - g.samples[0].t > VELOCITY_WINDOW_MS) g.samples.shift()
        this.moveSwipe(x)
        return
      }
      case 'press-drag': {
        if (e.cancelable) e.preventDefault()
        g.last = pointOf(e.touches[0])
        window.dispatchEvent(mouse('mousemove', g.last))
        return
      }
      case 'pinch': {
        if (e.touches.length < 2) return
        if (e.cancelable) e.preventDefault()
        const [a, b] = [pointOf(e.touches[0]), pointOf(e.touches[1])]
        g.focal = midpoint(a, b)
        g.zoom = pinchZoom(g.startZoom, g.startDistance, distance(a, b), g.target.minZoom, g.target.maxZoom)
        // If the page area scrolled under the fingers since the start (a pan that was already running), the layout moved with it.
        const layout = { ...g.layout, left: g.layout.left - (this.scroller.scrollLeft - g.scroll.x), top: g.layout.top - (this.scroller.scrollTop - g.scroll.y) }
        const scale = g.zoom / g.startZoom
        const t = pinchTranslate(layout, g.anchor, scale, g.focal)
        g.target.content.style.transform = `translate(${t.x}px, ${t.y}px) scale(${scale})`
        return
      }
    }
  }

  private onTouchEnd = (e: TouchEvent): void => {
    const g = this.gesture
    switch (g.kind) {
      case 'pending':
        clearTimeout(g.timer) // a tap: the browser's compatibility mouse events take it from here
        break
      case 'swipe':
        void this.finishSwipe(g, e.changedTouches[0]?.clientX ?? g.samples[g.samples.length - 1].x)
        this.gesture = { kind: 'done' }
        break
      case 'press-drag':
        // Cancelling the touchend also stops the browser sending its own mouse events for this touch.
        if (e.cancelable) e.preventDefault()
        window.dispatchEvent(mouse('mouseup', g.last))
        this.gesture = { kind: 'done' }
        break
      case 'pinch':
        if (e.touches.length < 2) {
          void this.commitPinch(g)
          this.gesture = { kind: 'done' }
        }
        break
    }
    if (e.touches.length === 0) this.finish()
  }

  private onTouchCancel = (e: TouchEvent): void => {
    const g = this.gesture
    if (g.kind === 'pending') clearTimeout(g.timer)
    if (g.kind === 'swipe') void this.animateTo(g.target.content, 0, SNAP_MS).then(() => clearTransform(g.target.content))
    if (g.kind === 'press-drag') window.dispatchEvent(mouse('mouseup', g.last))
    if (g.kind === 'pinch') void this.commitPinch(g)
    if (e.touches.length === 0) this.finish()
    else this.gesture = { kind: 'done' }
  }

  /** Listens to `target` for the move/end of a touch that started on it. */
  private track(target: EventTarget | null): void {
    if (!target || this.tracked.has(target)) return
    this.tracked.add(target)
    target.addEventListener('touchmove', this.onTouchMove as EventListener, { passive: false })
    target.addEventListener('touchend', this.onTouchEnd as EventListener, { passive: false })
    target.addEventListener('touchcancel', this.onTouchCancel as EventListener)
  }

  /** Every finger is up: back to idle, listening to nothing but the next touchstart. */
  private finish(): void {
    for (const target of this.tracked) {
      target.removeEventListener('touchmove', this.onTouchMove as EventListener)
      target.removeEventListener('touchend', this.onTouchEnd as EventListener)
      target.removeEventListener('touchcancel', this.onTouchCancel as EventListener)
    }
    this.tracked.clear()
    this.gesture = { kind: 'idle' }
  }

  /** Drops a gesture whose end never arrived, undoing what it left behind. */
  private abandon(): void {
    const g = this.gesture
    if (g.kind === 'pending') clearTimeout(g.timer)
    if ((g.kind === 'swipe' || g.kind === 'pinch') && !this.animating) clearTransform(g.target.content)
    if (g.kind === 'press-drag') window.dispatchEvent(mouse('mouseup', g.last)) // ends the overlay's drag as the finger left it
    this.finish()
  }

  /** Whether a horizontal drag of `dx` is a page-turn swipe: in a paged mode, with the pages already scrolled as far as they go that way. */
  private claimsSwipe(target: GestureTarget, dx: number): boolean {
    if (target.pageStep === 0) return false
    const s = this.scroller
    return dx < 0 ? s.scrollLeft >= s.scrollWidth - s.clientWidth - 1 : s.scrollLeft <= 1
  }

  private moveSwipe(x: number): void {
    const g = this.gesture
    if (g.kind !== 'swipe') return
    const offset = swipeOffset(x - g.start.x, g.canPrev, g.canNext)
    g.target.content.style.transform = `translateX(${offset}px)`
  }

  /** Released swipe: slide the pages off and the next ones in, or snap back. */
  private async finishSwipe(g: Extract<Gesture, { kind: 'swipe' }>, x: number): Promise<void> {
    const { content, nav } = g.target
    const first = g.samples[0]
    const last = g.samples[g.samples.length - 1]
    const velocity = last.t > first.t ? (last.x - first.x) / (last.t - first.t) : 0
    const width = this.scroller.clientWidth
    const direction = swipeOutcome(x - g.start.x, velocity, width, g.canPrev, g.canNext)
    this.animating = true
    try {
      if (direction === 0) {
        await this.animateTo(content, 0, SNAP_MS)
        return
      }
      await this.animateTo(content, -direction * width, TURN_MS)
      await (direction === 1 ? nav.next() : nav.prev())
      content.style.transition = 'none'
      content.style.transform = `translateX(${direction * width}px)`
      void content.offsetWidth // commit the jump before animating from it
      await this.animateTo(content, 0, TURN_MS)
    } finally {
      clearTransform(content)
      this.animating = false
    }
  }

  private animateTo(el: HTMLElement, x: number, ms: number): Promise<void> {
    if (reducedMotion()) {
      el.style.transform = `translateX(${x}px)`
      return Promise.resolve()
    }
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        el.removeEventListener('transitionend', done)
        resolve()
      }
      const timer = window.setTimeout(done, ms + 60) // transitionend never fires if nothing actually moved
      el.addEventListener('transitionend', done)
      el.style.transition = `transform ${ms}ms ease-out`
      el.style.transform = `translateX(${x}px)`
    })
  }

  private startPinch(t1: Touch, t2: Touch): void {
    const target = this.target()
    if (!target) {
      this.gesture = { kind: 'done' }
      return
    }
    const [a, b] = [pointOf(t1), pointOf(t2)]
    const focal = midpoint(a, b)
    const layout = pagesBox(target.content)
    const zoom = target.nav.getZoom()
    // Scale around the pages' own corner, which `pinchTranslate`'s maths is relative to.
    const own = target.content.getBoundingClientRect()
    target.content.style.transition = 'none'
    target.content.style.transformOrigin = `${layout.left - own.left}px ${layout.top - own.top}px`
    this.gesture = {
      kind: 'pinch',
      target,
      startZoom: zoom,
      startDistance: distance(a, b),
      layout,
      scroll: { x: this.scroller.scrollLeft, y: this.scroller.scrollTop },
      anchor: anchorIn(layout, focal),
      zoom,
      focal,
    }
  }

  /**
   * Applies a pinch's zoom for real, then swaps the preview transform for
   * the re-laid-out pages, scrolled so the spot that was under the fingers
   * stays there. The preview stays up until the new size reaches the
   * layout — immediately for a score's SVG, after the canvas re-render for
   * a PDF — so the pages never flash back to the old size.
   */
  private async commitPinch(g: Extract<Gesture, { kind: 'pinch' }>): Promise<void> {
    const { content, nav } = g.target
    if (Math.abs(g.zoom - g.startZoom) < 0.005) {
      clearTransform(content)
      return
    }
    this.animating = true
    try {
      // Measured with the preview's scale lifted, which would otherwise count as the new size.
      const width = (): number => untransformed(content, () => pagesBox(content).width)
      const widthBefore = width()
      nav.setZoom(g.zoom)
      await waitFor(() => Math.abs(width() - widthBefore) > 0.5, ZOOM_SETTLE_TIMEOUT_MS)
    } finally {
      clearTransform(content)
      this.animating = false
    }
    const delta = anchorScrollDelta(pagesBox(content), g.anchor, g.focal)
    this.scroller.scrollLeft += delta.x
    this.scroller.scrollTop += delta.y
  }

  /** The finger has been held still: start a mouse drag (measure selection) where it is. */
  private startPressDrag(): void {
    const g = this.gesture
    if (g.kind !== 'pending') return
    const hit = document.elementFromPoint(g.start.x, g.start.y)
    if (!hit || !this.scroller.contains(hit)) {
      this.gesture = { kind: 'native' }
      return
    }
    this.gesture = { kind: 'press-drag', last: g.start }
    hit.dispatchEvent(mouse('mousedown', g.start))
    navigator.vibrate?.(15)
  }
}

function pointOf(t: Touch): Point {
  return { x: t.clientX, y: t.clientY }
}

function midpoint(a: Point, b: Point): Point {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
}

function distance(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y)
}

function mouse(type: 'mousedown' | 'mousemove' | 'mouseup', p: Point): MouseEvent {
  return new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, buttons: type === 'mouseup' ? 0 : 1, clientX: p.x, clientY: p.y })
}

/**
 * The client box around every page in `content` — not `content`'s own box,
 * which can be stretched to the page area's height (a PDF display is a flex
 * item) and so wouldn't grow with the zoom.
 */
function pagesBox(content: HTMLElement): Box {
  const stages = content.matches('.page-stage:not(.book-spread)') ? [content] : Array.from(content.querySelectorAll<HTMLElement>('.page-stage'))
  const rects = (stages.length > 0 ? stages : [content]).map((s) => s.getBoundingClientRect())
  const left = Math.min(...rects.map((r) => r.left))
  const top = Math.min(...rects.map((r) => r.top))
  const right = Math.max(...rects.map((r) => r.right))
  const bottom = Math.max(...rects.map((r) => r.bottom))
  return { left, top, width: right - left, height: bottom - top }
}

/** `measure()` taken with `el`'s preview transform briefly lifted. */
function untransformed<T>(el: HTMLElement, measure: () => T): T {
  const transform = el.style.transform
  el.style.transform = ''
  const result = measure()
  el.style.transform = transform
  return result
}

function clearTransform(el: HTMLElement): void {
  el.style.transition = ''
  el.style.transform = ''
  el.style.transformOrigin = ''
}

function reducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/** Resolves once `ready()` is true (checked each frame), or after `timeoutMs` regardless. */
function waitFor(ready: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = performance.now() + timeoutMs
  return new Promise((resolve) => {
    const check = (): void => {
      if (ready() || performance.now() > deadline) resolve()
      else requestAnimationFrame(check)
    }
    check()
  })
}
