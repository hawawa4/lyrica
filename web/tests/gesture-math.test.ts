import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  anchorIn,
  anchorScrollDelta,
  pinchTranslate,
  pinchZoom,
  swipeOffset,
  swipeOutcome,
  RUBBER_BAND,
} from '../src/views/practice/gesture-math'

describe('swipeOutcome', () => {
  const width = 800

  test('a long, slow drag left turns to the next page; right to the previous', () => {
    assert.equal(swipeOutcome(-300, -0.1, width, true, true), 1)
    assert.equal(swipeOutcome(300, 0.1, width, true, true), -1)
  })

  test('a short slow drag snaps back', () => {
    assert.equal(swipeOutcome(-100, -0.1, width, true, true), 0)
  })

  test('a short flick turns', () => {
    assert.equal(swipeOutcome(-60, -1, width, true, true), 1)
    assert.equal(swipeOutcome(60, 1, width, true, true), -1)
  })

  test('a fast but tiny movement does not turn', () => {
    assert.equal(swipeOutcome(-15, -2, width, true, true), 0)
  })

  test('nothing to turn to: snaps back', () => {
    assert.equal(swipeOutcome(-500, -2, width, true, false), 0)
    assert.equal(swipeOutcome(500, 2, width, false, true), 0)
  })

  test('dragged out then flicked back: snaps back', () => {
    assert.equal(swipeOutcome(-300, 0.8, width, true, true), 0)
  })
})

describe('swipeOffset', () => {
  test('follows the finger with a page to turn to', () => {
    assert.equal(swipeOffset(-120, true, true), -120)
  })

  test('resists past the first/last page', () => {
    assert.equal(swipeOffset(-100, true, false), -100 * RUBBER_BAND)
    assert.equal(swipeOffset(100, false, true), 100 * RUBBER_BAND)
    assert.equal(swipeOffset(-100, false, true), -100)
  })
})

describe('pinchZoom', () => {
  test('scales with finger spread', () => {
    assert.equal(pinchZoom(1, 100, 200, 0.3, 3), 2)
    assert.equal(pinchZoom(2, 200, 100, 0.3, 3), 1)
  })

  test('clamps to the display limits', () => {
    assert.equal(pinchZoom(1, 100, 1000, 0.3, 3), 3)
    assert.equal(pinchZoom(1, 100, 10, 0.5, 3), 0.5)
  })

  test('a degenerate start distance keeps the zoom', () => {
    assert.equal(pinchZoom(1.5, 0, 100, 0.3, 3), 1.5)
  })
})

describe('pinch anchoring', () => {
  const layout = { left: 100, top: 50, width: 400, height: 600 }

  test('the anchor is where the fingers are, as fractions of the box', () => {
    assert.deepEqual(anchorIn(layout, { x: 300, y: 350 }), { x: 0.5, y: 0.5 })
  })

  test('the preview keeps the anchor under the (moved) fingers', () => {
    const anchor = anchorIn(layout, { x: 200, y: 200 })
    const focal = { x: 250, y: 260 }
    const scale = 2
    const t = pinchTranslate(layout, anchor, scale, focal)
    // With transform-origin 0 0, local point p is drawn at layout.left + t.x + scale * p.
    assert.equal(layout.left + t.x + scale * anchor.x * layout.width, focal.x)
    assert.equal(layout.top + t.y + scale * anchor.y * layout.height, focal.y)
  })

  test('scale 1 with unmoved fingers is no translation', () => {
    const focal = { x: 200, y: 200 }
    assert.deepEqual(pinchTranslate(layout, anchorIn(layout, focal), 1, focal), { x: 0, y: 0 })
  })

  test('after committing, scrolling by the delta brings the anchor back under the fingers', () => {
    const anchor = anchorIn(layout, { x: 200, y: 200 })
    const focal = { x: 200, y: 200 }
    const relaid = { left: 80, top: 50, width: 800, height: 1200 } // doubled, re-centred by the layout
    const delta = anchorScrollDelta(relaid, anchor, focal)
    // Scrolling by delta moves the box by -delta.
    assert.equal(relaid.left - delta.x + anchor.x * relaid.width, focal.x)
    assert.equal(relaid.top - delta.y + anchor.y * relaid.height, focal.y)
  })
})
