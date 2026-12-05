/**
 * Pure maths behind the page area's touch gestures (`touch-gestures.ts`):
 * when a horizontal swipe turns the page, and where a pinch draws and leaves
 * the pages. DOM-free so it can be unit-tested.
 */

export interface Point {
  x: number
  y: number
}

/** A client-space box (a `DOMRect`'s shape). */
export interface Box {
  left: number
  top: number
  width: number
  height: number
}

/** Fraction of the swipe area's width past which a released swipe turns the page whatever its speed. */
export const SWIPE_DISTANCE_FRACTION = 0.25
/** A release faster than this (px/ms) — a flick — turns the page even if it travelled less than `SWIPE_DISTANCE_FRACTION`… */
export const FLICK_VELOCITY = 0.4
/** …as long as it moved at least this far (px), so a wobbly tap never turns. */
export const FLICK_MIN_DISTANCE = 30
/** How much of the finger's travel the pages follow when there's no page to turn to (the first/last page) — the "rubber band" resistance. */
export const RUBBER_BAND = 0.3

/**
 * Which way a released horizontal swipe turns: `1` next page (finger moved
 * left), `-1` previous page (moved right), `0` snap back. `dx` is the
 * finger's total travel, `velocity` its speed at release (px/ms, signed like
 * `dx`), `width` the swipe area's width. A release moving against the swipe
 * (a drag out then back) snaps back.
 */
export function swipeOutcome(dx: number, velocity: number, width: number, canPrev: boolean, canNext: boolean): -1 | 0 | 1 {
  const direction = dx < 0 ? 1 : -1
  if (dx === 0 || (direction === 1 ? !canNext : !canPrev)) return 0
  if (velocity !== 0 && Math.sign(velocity) !== Math.sign(dx) && Math.abs(velocity) > FLICK_VELOCITY / 2) return 0
  const far = Math.abs(dx) >= width * SWIPE_DISTANCE_FRACTION
  const flick = Math.abs(velocity) >= FLICK_VELOCITY && Math.abs(dx) >= FLICK_MIN_DISTANCE
  return far || flick ? direction : 0
}

/** Where the pages are drawn while dragged `dx` sideways: following the finger, or resisting when there's nothing to turn to. */
export function swipeOffset(dx: number, canPrev: boolean, canNext: boolean): number {
  const blocked = dx < 0 ? !canNext : !canPrev
  return blocked ? dx * RUBBER_BAND : dx
}

/** The zoom a pinch asks for — `startZoom` scaled by how far the fingers spread, clamped to the display's limits. */
export function pinchZoom(startZoom: number, startDistance: number, distance: number, minZoom: number, maxZoom: number): number {
  if (startDistance <= 0) return startZoom
  return Math.min(maxZoom, Math.max(minZoom, (startZoom * distance) / startDistance))
}

/** Where `point` lies in `box`, as fractions of its size — the spot under the fingers that a pinch keeps there. */
export function anchorIn(box: Box, point: Point): Point {
  return {
    x: box.width > 0 ? (point.x - box.left) / box.width : 0,
    y: box.height > 0 ? (point.y - box.top) / box.height : 0,
  }
}

/**
 * The live preview of a pinch: a `translate(x, y) scale(scale)` (with
 * `transform-origin` at `layout`'s top-left corner) that draws content laid out at `layout` scaled by
 * `scale`, with its `anchor` point under `focal` (the fingers' midpoint).
 */
export function pinchTranslate(layout: Box, anchor: Point, scale: number, focal: Point): Point {
  return {
    x: focal.x - layout.left - scale * anchor.x * layout.width,
    y: focal.y - layout.top - scale * anchor.y * layout.height,
  }
}

/** How far to scroll so content now laid out at `box` has its `anchor` point back under `focal` — the pinch's committed counterpart of `pinchTranslate`. */
export function anchorScrollDelta(box: Box, anchor: Point, focal: Point): Point {
  return {
    x: box.left + anchor.x * box.width - focal.x,
    y: box.top + anchor.y * box.height - focal.y,
  }
}
