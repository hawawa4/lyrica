import { Cursor } from '../../render/Cursor'
import { PlaybackHeadMarker } from '../../render/PlaybackHeadMarker'
import type { CalibrationPoint, TimelineEvent } from '../../types'
import { indexAtOrBefore } from '../../util'
import { displayMode, measureTimes, type MsczTabState, type TabState } from './tab-state'

/**
 * Where playback is, on the page: the head marker (always shown, where play
 * starts or resumes) and, for a `.mscz` while playing, a box around the
 * measure playing. One of each, shared by every tab and re-mounted onto
 * whichever page-stage holds the head's measure.
 *
 * While playing, a `Cursor` polls the engine's position and moves both —
 * turning the page, and in scroll mode scrolling, to keep up — and keeps the
 * tab's `headMs` current. A PDF has no measure boxes, only points: its
 * playing measure is highlighted by the measure overlay instead.
 */
export class Playhead {
  private readonly marker = new PlaybackHeadMarker()
  private readonly box: HTMLDivElement
  private readonly msczCursor: Cursor<TimelineEvent>
  private readonly pdfCursor: Cursor<CalibrationPoint>

  /** `pageArea`: the scrolling page area. `activeTab`: the tab on screen — the only one the playhead is ever drawn for. */
  constructor(
    private readonly pageArea: HTMLElement,
    private readonly activeTab: () => TabState | null,
  ) {
    this.box = document.createElement('div')
    Object.assign(this.box.style, {
      position: 'absolute',
      border: '2px solid var(--cursor-box)',
      background: 'var(--cursor-fill)',
      pointerEvents: 'none',
      display: 'none',
    })

    this.msczCursor = new Cursor<TimelineEvent>((event) => {
      const tab = this.activeTab()
      if (tab?.kind !== 'mscz') return
      if (!tab.pageView.stageFor(event.page)) void tab.pageView.showPage(event.page)
      this.mountOn(tab, event.page)
      const { width, height } = msczPageSize(tab, event.page)
      Object.assign(this.box.style, {
        display: 'block',
        left: `${(event.bbox.x / width) * 100}%`,
        top: `${(event.bbox.y / height) * 100}%`,
        width: `${(event.bbox.sx / width) * 100}%`,
        height: `${(event.bbox.sy / height) * 100}%`,
      })
      this.marker.setPosition((event.bbox.x / width) * 100, (event.bbox.y / height) * 100)
      this.reveal(tab, this.box)
      tab.headMs = event.time_ms
    })

    this.pdfCursor = new Cursor<CalibrationPoint>((point, index) => {
      const tab = this.activeTab()
      if (tab?.kind !== 'pdf') return
      if (!tab.pageView.stageFor(point.page)) void tab.pageView.showPage(point.page)
      tab.pageView.setPlayingIndex(point.page, index)
      tab.pageView.stageFor(point.page)?.appendChild(this.marker.el)
      this.marker.setPosition(point.x * 100, point.y * 100) // a point's x/y are already fractions of its page
      this.reveal(tab, this.marker.el)
      tab.headMs = point.time_ms
    })
  }

  /** Follows `tab`'s measures from now on (`null`: nothing to follow). Call again whenever they change. */
  follow(tab: TabState | null): void {
    this.msczCursor.setItems(tab?.kind === 'mscz' ? (tab.timeline?.events ?? null) : null)
    this.pdfCursor.setItems(tab?.kind === 'pdf' ? tab.pageView.points : null)
  }

  /** Starts tracking playback of `tab` (already being `follow`ed). */
  start(tab: TabState): void {
    if (tab.kind === 'mscz') this.msczCursor.start()
    else this.pdfCursor.start()
  }

  /** The head was moved by hand (a seek): ignore engine positions polled before it. */
  resync(): void {
    this.msczCursor.resync()
    this.pdfCursor.resync()
  }

  /** Stops tracking playback, leaving everything where it is (paused mid-measure, the highlight still means something). */
  pause(): void {
    this.msczCursor.stop()
    this.pdfCursor.stop()
  }

  /** Stops tracking playback. The marker stays where the head is; the playing-measure highlight goes. */
  stop(tab: TabState | null): void {
    this.pause()
    this.box.style.display = 'none'
    if (tab?.kind === 'pdf') tab.pageView.setPlayingIndex(null, null)
  }

  /** Takes the marker and box off the page (before the stage holding them is torn down). While playing, the next measure brings them back. */
  detach(): void {
    this.marker.el.remove()
    this.box.remove()
    this.box.style.display = 'none'
  }

  /** Mounts the marker and box onto the stage showing `page`, if any. */
  mountOn(tab: MsczTabState, page: number): void {
    const stage = tab.pageView.stageFor(page)
    if (!stage) return
    if (this.box.parentElement !== stage) stage.appendChild(this.box)
    if (this.marker.el.parentElement !== stage) stage.appendChild(this.marker.el)
  }

  /**
   * Puts the marker on the measure `tab`'s head is in (the last one starting
   * at or before `headMs`). With `turnPage`, shows that measure's page first
   * if it isn't showing. Without, a head whose page isn't showing — the user
   * turned away from it — takes the marker (and the box) off the page rather
   * than leaving it at the same spot on a different page.
   */
  place(tab: TabState, turnPage = true): void {
    const index = indexAtOrBefore(measureTimes(tab), tab.headMs)
    const page = tab.kind === 'mscz' ? tab.timeline?.events[index]?.page : tab.pageView.points[index]?.page
    if (page === undefined) return
    if (turnPage && !tab.pageView.stageFor(page)) void tab.pageView.showPage(page)
    if (this.activeTab() !== tab) return
    const stage = tab.pageView.stageFor(page)
    if (!stage) {
      this.detach()
      return
    }
    if (tab.kind === 'mscz') {
      const { bbox } = tab.timeline!.events[index]
      this.mountOn(tab, page)
      const { width, height } = msczPageSize(tab, page)
      this.marker.setPosition((bbox.x / width) * 100, (bbox.y / height) * 100)
    } else {
      const point = tab.pageView.points[index]
      stage.appendChild(this.marker.el)
      this.marker.setPosition(point.x * 100, point.y * 100)
    }
  }

  /** Scroll mode only: brings `el` into view if it has drifted out of the visible part of the page area. */
  private reveal(tab: TabState, el: HTMLElement): void {
    if (!displayMode(tab).scroll) return
    const area = this.pageArea.getBoundingClientRect()
    const r = el.getBoundingClientRect()
    const margin = 60
    if (r.top >= area.top + margin && r.bottom <= area.bottom - margin && r.left >= area.left + margin && r.right <= area.right - margin) return
    el.scrollIntoView({ block: 'center', inline: 'center' })
  }
}

/**
 * A `.mscz` page's native width/height (its rendered SVG's viewBox) — what
 * timeline bboxes and measure positions are measured in. 1×1 (no NaNs) if
 * the page isn't rendered anywhere.
 */
export function msczPageSize(tab: MsczTabState, page: number): { width: number; height: number } {
  const viewBox = tab.pageView.stageFor(page)?.querySelector('svg')?.getAttribute('viewBox')?.split(' ')
  if (!viewBox || viewBox.length < 4) return { width: 1, height: 1 }
  return { width: parseFloat(viewBox[2]) || 1, height: parseFloat(viewBox[3]) || 1 }
}
