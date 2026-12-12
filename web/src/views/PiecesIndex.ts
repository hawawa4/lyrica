import { icon } from '../icons'
import type { Piece } from '../types'

/**
 * Lists auto-detected piece boundaries for the currently open score (see
 * `detectPieces`/`crates/core/src/pieces.rs`) and lets the user click one to
 * jump to it. Read-only — pieces are detected from the file's own title
 * frames, not user-created, unlike markers. Hidden entirely when a
 * file has 0 or 1 detected boundaries (i.e. isn't actually a multi-piece
 * combined file). Whether it's open is the practice view's call (the pieces
 * drawer); its close button just asks.
 */
export class PiecesIndex {
  private readonly root: HTMLDivElement
  private readonly listEl: HTMLUListElement
  private onJump: ((elid: number) => void) | null = null
  private onCloseCallback: (() => void) | null = null

  constructor(container: HTMLElement) {
    this.root = document.createElement('div')
    this.root.className = 'sidebar-section'
    this.root.style.display = 'none'
    this.root.innerHTML = `
      <div class="sidebar-section-header">
        <span class="sidebar-section-title">Pieces</span>
        <button class="icon-btn sm" type="button" title="Hide the pieces list" aria-label="Hide the pieces list">${icon('chevron_left', 18)}</button>
      </div>
      <ul class="panel-list"></ul>
    `
    container.appendChild(this.root)
    this.listEl = this.root.querySelector('ul')!
    this.root.querySelector('button')!.addEventListener('click', () => this.onCloseCallback?.())
  }

  /** The list's close button was clicked. */
  onClose(callback: () => void): void {
    this.onCloseCallback = callback
  }

  /**
   * `callback` receives `Piece.start_measure_index`, which despite the
   * name is in the *printed/non-unrolled* `elid` index space (webmscore's
   * `measurePositions().elements[]`, document order) — NOT the same space as
   * `TimelineEvent.measure_index` (the repeats-unrolled `events[]` space).
   * Callers must look this up via `TimelineEvent.source_elid`, not
   * `measure_index`, or jumps land on the wrong page for any piece after the
   * first repeat anywhere earlier in the file.
   */
  onJumpToElid(callback: (elid: number) => void): void {
    this.onJump = callback
  }

  /** Shows `pieces` (detected once per opened score, see `PracticeView`'s tab state); `null` clears it. */
  setPieces(pieces: Piece[] | null): void {
    this.render(pieces ?? [])
  }

  private render(pieces: Piece[]): void {
    this.listEl.innerHTML = ''
    if (pieces.length <= 1) {
      this.root.style.display = 'none'
      return
    }
    this.root.style.display = 'block'
    for (const [i, piece] of pieces.entries()) {
      const li = document.createElement('li')
      li.className = 'panel-list-item'
      const index = document.createElement('span')
      index.className = 'index'
      index.textContent = String(i + 1)
      li.appendChild(index)
      const label = document.createElement('span')
      label.className = 'label'
      label.textContent = piece.title
      li.appendChild(label)
      li.title = piece.title
      li.addEventListener('click', () => this.onJump?.(piece.start_measure_index))
      this.listEl.appendChild(li)
    }
  }
}
