import type { CalibrationPoint, Piece, StaffRole, Timeline, TimelineEvent } from '../../types'
import type { PointRange } from '../CalibrationOverlay'
import { indexAtOrBefore } from '../../util'

/**
 * The practice view's pure timing logic — loops, seeks and tempo maths over
 * a `.mscz` timeline or a PDF's measure points. No DOM, no IPC: everything
 * here is unit-tested (`web/tests/timing.test.ts`).
 *
 * Two index spaces meet here. A `.mscz` timeline is *repeats-unrolled*: a
 * printed measure (`source_elid`, its index in webmscore's
 * `measurePositions().elements`) appears once per pass. Anything the user
 * points at — a click, a selection, a typed measure number, a piece start —
 * is a printed measure, so it's looked up by `source_elid` and resolved to
 * the pass nearest the playback head.
 */

/** Which staves of a `.mscz` sound: both, or just the upper/lower one of each multi-staff part (a piano's right/left hand). */
export type StaffMode = 'both' | 'upper' | 'lower'

/** The `set_enabled_tracks` mask for `mode`: `null` (everything) unless a staff is being muted. Single-staff parts always sound. */
export function enabledTracksFor(roles: StaffRole[], mode: StaffMode): boolean[] | null {
  if (mode === 'both' || roles.length === 0) return null
  return roles.map((role) => role === 'solo' || role === mode)
}

/**
 * The `[loop_start_ms, loop_end_ms]` pair, in the timeline's 1.0x space, for
 * the measures with `startElid <= source_elid <= endElid`.
 *
 * A printed measure can appear several times in the (repeats-unrolled)
 * timeline, so the matching events form one run per pass. Looping takes a
 * single run — the one playing at `headMs`, else the one starting nearest to
 * it — rather than from the first pass's start to the last pass's end, which
 * would drag in everything between the repeats.
 *
 * The loop ends where the next event starts, so the last selected measure
 * plays out in full; for the final measure there is no next event, so it
 * ends at the timeline's `end_ms`.
 */
export function loopRegionForElidRange(
  timeline: Timeline,
  startElid: number,
  endElid: number,
  headMs: number,
): [number, number] | null {
  const { events } = timeline
  const runs: [number, number][] = [] // inclusive event index ranges
  let runStart = -1
  for (let i = 0; i < events.length; i++) {
    const inRange = events[i].source_elid >= startElid && events[i].source_elid <= endElid
    if (inRange && runStart < 0) runStart = i
    if (!inRange && runStart >= 0) {
      runs.push([runStart, i - 1])
      runStart = -1
    }
  }
  if (runStart >= 0) runs.push([runStart, events.length - 1])
  if (runs.length === 0) return null

  const endMsOfRun = ([, last]: [number, number]): number =>
    events[last + 1]?.time_ms ?? Math.max(timeline.end_ms ?? 0, timeline.duration_ms)
  const startMsOfRun = ([first]: [number, number]): number => events[first].time_ms

  let best = runs[0]
  let bestDistance = Infinity
  for (const run of runs) {
    const start = startMsOfRun(run)
    const end = endMsOfRun(run)
    const distance = headMs >= start && headMs < end ? 0 : Math.min(Math.abs(headMs - start), Math.abs(headMs - end))
    if (distance < bestDistance) {
      best = run
      bestDistance = distance
    }
  }

  const startMs = startMsOfRun(best)
  const endMs = endMsOfRun(best)
  return endMs > startMs ? [startMs, endMs] : null
}


/** A printed measure's event in the pass nearest `headMs` — clicking inside a repeated section you're already in doesn't jump back a whole pass. */
export function eventForElidNearHead(timeline: Timeline, elid: number, headMs: number): TimelineEvent | null {
  let best: TimelineEvent | null = null
  for (const e of timeline.events) {
    if (e.source_elid !== elid) continue
    if (!best || Math.abs(e.time_ms - headMs) < Math.abs(best.time_ms - headMs)) best = e
  }
  return best
}

/**
 * Start time of the piece playing at `positionMs`: the latest piece boundary
 * at or before the measure playing then, matched in the same unrolled pass
 * (searching back from it), so a repeat inside the piece doesn't confuse it.
 * A single-piece file has its only boundary at measure 0, i.e. time 0.
 */
export function pieceStartMs(events: TimelineEvent[], pieces: Piece[], positionMs: number): number {
  const current = indexAtOrBefore(
    events.map((e) => e.time_ms),
    positionMs,
  )
  if (current < 0) return 0
  const elid = events[current].source_elid
  const pieceStartElid = pieces.reduce((best, p) => (p.start_measure_index <= elid ? Math.max(best, p.start_measure_index) : best), 0)
  for (let i = current; i >= 0; i--) {
    if (events[i].source_elid === pieceStartElid) return events[i].time_ms
  }
  return 0
}

/** One measure's length (ms) at a PDF's tempo — its measure points are spaced exactly this far apart. */
export function pdfMeasureMs(tempo: { bpm: number; numerator: number }): number {
  return (tempo.numerator * 60_000) / tempo.bpm
}

/**
 * The loop over a PDF selection: from the first selected measure's point to
 * the next point after the last one (or, for the final measure, one measure
 * past it at the spacing of the last two).
 */
export function loopRegionForPointRange(points: CalibrationPoint[], range: PointRange): [number, number] | null {
  const startMs = points[range.startIndex]?.time_ms
  if (startMs === undefined) return null
  const last = points[points.length - 1].time_ms
  const measureMs = points.length >= 2 ? last - points[points.length - 2].time_ms : 2000
  const endMs = points[range.endIndex + 1]?.time_ms ?? last + measureMs
  return [startMs, endMs]
}

/**
 * Maps a time on the old point spacing to the same spot on the new one, by
 * interpolating between the points (index i sits at `old[i]` / `fresh[i]`)
 * — so the head and a loop stay on the same measures across a tempo change.
 */
export function remapPointTime(ms: number, old: CalibrationPoint[], fresh: CalibrationPoint[]): number {
  const n = Math.min(old.length, fresh.length)
  if (n < 2) return ms
  let i = 0
  while (i < n - 2 && old[i + 1].time_ms <= ms) i++
  const span = old[i + 1].time_ms - old[i].time_ms || 1
  const t = (ms - old[i].time_ms) / span
  return fresh[i].time_ms + t * (fresh[i + 1].time_ms - fresh[i].time_ms)
}
