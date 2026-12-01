import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  enabledTracksFor,
  eventForElidNearHead,
  loopRegionForElidRange,
  loopRegionForPointRange,
  pdfMeasureMs,
  pieceStartMs,
  remapPointTime,
} from '../src/views/practice/timing'
import { indexAtOrBefore } from '../src/util'
import type { CalibrationPoint, Timeline, TimelineEvent } from '../src/types'

/** A timeline whose events play the printed measures `elids` in order, one second each. */
function timeline(elids: number[]): Timeline {
  const events: TimelineEvent[] = elids.map((source_elid, i) => ({
    measure_index: i,
    source_elid,
    time_ms: i * 1000,
    page: 0,
    bbox: { x: 0, y: 0, sx: 1, sy: 1 },
  }))
  return { events, duration_ms: (elids.length - 1) * 1000, end_ms: elids.length * 1000, tempo_map: [] }
}

const points = (times: number[]): CalibrationPoint[] => times.map((time_ms, measure) => ({ page: 0, x: 0, y: 0, time_ms, measure }))

describe('indexAtOrBefore', () => {
  const times = [0, 1000, 2000]
  test('finds the last time at or before', () => {
    assert.equal(indexAtOrBefore(times, 1000), 1)
    assert.equal(indexAtOrBefore(times, 1999), 1)
    assert.equal(indexAtOrBefore(times, 5000), 2)
  })
  test('clamps to the first, and is -1 only when empty', () => {
    assert.equal(indexAtOrBefore(times, -50), 0)
    assert.equal(indexAtOrBefore([], 10), -1)
  })
})

describe('enabledTracksFor', () => {
  test('plays everything for both staves, or unknown roles', () => {
    assert.equal(enabledTracksFor(['upper', 'lower'], 'both'), null)
    assert.equal(enabledTracksFor([], 'upper'), null)
  })
  test('mutes the other staff, never a single-staff part', () => {
    assert.deepEqual(enabledTracksFor(['upper', 'lower', 'solo'], 'upper'), [true, false, true])
    assert.deepEqual(enabledTracksFor(['upper', 'lower', 'solo'], 'lower'), [false, true, true])
  })
})

describe('loopRegionForElidRange', () => {
  // Measures 1-2 are repeated: 0 1 2 | 1 2 | 3
  const tl = timeline([0, 1, 2, 1, 2, 3])
  test('loops the pass nearest the head', () => {
    assert.deepEqual(loopRegionForElidRange(tl, 1, 1, 0), [1000, 2000])
    assert.deepEqual(loopRegionForElidRange(tl, 1, 1, 3500), [3000, 4000])
  })
  test('back-to-back passes of a whole repeated section are one run', () => {
    assert.deepEqual(loopRegionForElidRange(tl, 1, 2, 0), [1000, 5000])
  })
  test('the final measure ends at end_ms', () => {
    assert.deepEqual(loopRegionForElidRange(tl, 3, 3, 0), [5000, 6000])
  })
  test('nothing to loop for a measure that never plays', () => {
    assert.equal(loopRegionForElidRange(tl, 9, 9, 0), null)
  })
})

describe('eventForElidNearHead', () => {
  const tl = timeline([0, 1, 2, 1, 2, 3])
  test('picks the pass nearest the head', () => {
    assert.equal(eventForElidNearHead(tl, 1, 0)?.time_ms, 1000)
    assert.equal(eventForElidNearHead(tl, 1, 3500)?.time_ms, 3000)
    assert.equal(eventForElidNearHead(tl, 7, 0), null)
  })
})

describe('pieceStartMs', () => {
  // Two pieces (starting at measures 0 and 2); the second repeats: 0 1 | 2 3 | 2 3 4
  const { events } = timeline([0, 1, 2, 3, 2, 3, 4])
  const pieces = [
    { start_measure_index: 0, title: 'One' },
    { start_measure_index: 2, title: 'Two' },
  ]
  test('the first piece starts at 0', () => {
    assert.equal(pieceStartMs(events, pieces, 1500), 0)
  })
  test("a later piece's start, in the pass being played", () => {
    assert.equal(pieceStartMs(events, pieces, 3200), 2000)
    assert.equal(pieceStartMs(events, pieces, 5200), 4000)
  })
  test('no events, no pieces', () => {
    assert.equal(pieceStartMs([], pieces, 1000), 0)
    assert.equal(pieceStartMs(events, [], 5200), 0)
  })
})

describe('PDF timing', () => {
  test('a measure lasts numerator beats at the tempo', () => {
    assert.equal(pdfMeasureMs({ bpm: 120, numerator: 4 }), 2000)
    assert.equal(pdfMeasureMs({ bpm: 60, numerator: 3 }), 3000)
  })

  test('a point-range loop runs to the next point, or one measure past the last', () => {
    const p = points([0, 2000, 4000])
    assert.deepEqual(loopRegionForPointRange(p, { startIndex: 0, endIndex: 0 }), [0, 2000])
    assert.deepEqual(loopRegionForPointRange(p, { startIndex: 1, endIndex: 2 }), [2000, 6000])
    assert.equal(loopRegionForPointRange(p, { startIndex: 5, endIndex: 5 }), null)
  })

  test('a time keeps its place between points across a re-spacing', () => {
    const old = points([0, 1000, 2000])
    const fresh = points([0, 2000, 4000])
    assert.equal(remapPointTime(500, old, fresh), 1000)
    assert.equal(remapPointTime(2000, old, fresh), 4000)
    assert.equal(remapPointTime(2500, old, fresh), 5000) // past the last point: the last spacing, extended
    assert.equal(remapPointTime(700, points([0]), points([0])), 700)
  })
})
