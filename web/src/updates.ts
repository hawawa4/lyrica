import { checkForUpdate, installUpdate, isAndroid, isTauri, restartApp } from './api-client'
import type { UpdateInfo, UpdateProgress } from './types'

/**
 * - `idle`: not checked yet. `checking`: asking GitHub.
 * - `current`: this is the latest release. `available`: a newer one exists.
 * - `installing`/`installed`: downloading and putting it in place / done, waiting for a restart.
 * - `check-failed`: the check itself failed. `install-failed`: the update did.
 */
export type UpdateStatus = 'idle' | 'checking' | 'current' | 'available' | 'installing' | 'installed' | 'check-failed' | 'install-failed'

export interface UpdateState {
  status: UpdateStatus
  /** What the last successful check found. */
  info: UpdateInfo | null
  /** Download/install progress while `installing`. */
  progress: UpdateProgress | null
  /** What went wrong, for the `*-failed` states. */
  error: string
}

/**
 * The app's one view of "is there a newer Lyrica, and how far along is
 * installing it", shared by everything that shows it: the library's update
 * chip (`UpdateNotice`), the settings page, the settings button's badge.
 * Each subscribes and renders from the state; only the user's clicks ever
 * install or restart anything.
 *
 * Checked silently once per launch (a failure is only logged — an update
 * check isn't worth interrupting anyone over), and again on request from the
 * settings, where a failure is shown. Desktop only: Android updates come as
 * a new APK, and a plain browser has nothing to update.
 */
export class Updates {
  private state: UpdateState = { status: 'idle', info: null, progress: null, error: '' }
  private readonly listeners = new Set<(state: UpdateState) => void>()

  /** Whether this copy of the app can look for updates at all. */
  get supported(): boolean {
    return isTauri() && !isAndroid()
  }

  get current(): UpdateState {
    return this.state
  }

  /** Calls `listener` now and on every change; returns the unsubscribe. */
  subscribe(listener: (state: UpdateState) => void): () => void {
    this.listeners.add(listener)
    listener(this.state)
    return () => this.listeners.delete(listener)
  }

  /** The launch check: once, and silent — a failure leaves the state as if it never ran. */
  async checkOnLaunch(): Promise<void> {
    if (!this.supported || this.state.status !== 'idle') return
    await this.check(true)
  }

  /** Asks GitHub for the latest release. `silent`: a failure isn't reported (the state goes back to what it was). */
  async check(silent = false): Promise<void> {
    if (!this.supported || this.state.status === 'checking' || this.state.status === 'installing') return
    const before = this.state
    this.set({ status: 'checking', error: '' })
    try {
      const info = await checkForUpdate()
      this.set({ status: info.available ? 'available' : 'current', info })
    } catch (e) {
      console.warn('Update check failed:', e)
      if (silent) this.set(before)
      else this.set({ status: 'check-failed', error: String(e) })
    }
  }

  /** Downloads and installs the release found by the last check — or, for a copy that can't update itself, opens its release page. */
  async install(): Promise<void> {
    const info = this.state.info
    if (!info?.available || this.state.status === 'installing') return
    if (!info.can_install) {
      await this.openReleasePage()
      return
    }
    this.set({ status: 'installing', progress: null, error: '' })
    try {
      await installUpdate((progress) => this.set({ progress }))
      this.set({ status: 'installed' })
    } catch (e) {
      console.error('Update failed:', e)
      this.set({ status: 'install-failed', error: String(e) })
    }
  }

  async restart(): Promise<void> {
    try {
      await restartApp()
    } catch (e) {
      console.error('Restart failed:', e)
      this.set({ status: 'install-failed', error: String(e) })
    }
  }

  async openReleasePage(): Promise<void> {
    const url = this.state.info?.page_url
    if (!url) return
    try {
      const { openUrl } = await import('@tauri-apps/plugin-opener')
      await openUrl(url)
    } catch (e) {
      console.error('Failed to open the release page:', e)
    }
  }

  private set(change: Partial<UpdateState>): void {
    this.state = { ...this.state, ...change }
    for (const listener of this.listeners) listener(this.state)
  }
}

/** Human-readable download/install progress for `state` (while `installing`). */
export function progressText(state: UpdateState): string {
  const p = state.progress
  if (p?.phase === 'installing') return state.info?.kind === 'deb' ? 'Waiting for the package installer…' : 'Installing…'
  if (p?.phase === 'downloading') {
    const mb = (n: number): string => (n / (1024 * 1024)).toFixed(1)
    return p.total > 0 ? `Downloading… ${mb(p.done)} / ${mb(p.total)} MB` : `Downloading… ${mb(p.done)} MB`
  }
  return 'Starting…'
}

/** The progress bar's fill (0-100), or `null` while the size is unknown (an indeterminate bar). */
export function progressPercent(state: UpdateState): number | null {
  const p = state.progress
  return p?.phase === 'downloading' && p.total > 0 ? Math.min(100, (p.done / p.total) * 100) : null
}
