import { progressPercent, progressText, type Updates, type UpdateState } from '../updates'

/**
 * A small, non-modal "new version available" chip pinned to the library
 * view's bottom-right corner. No dialogs and no toasts: it only appears once
 * a check finds a newer GitHub release, can be dismissed for the session, and
 * the update itself only starts when its button is clicked. It's one view of
 * the shared `Updates` state — the settings page is the other, so an update
 * started there shows its progress here too.
 *
 * Install is whatever the Rust side decides fits this copy (replace the
 * AppImage, or apt via the system password prompt for a `.deb`); when the app
 * can't update itself (`can_install` false) the button opens the release page.
 */
export class UpdateNotice {
  private readonly root: HTMLDivElement
  private readonly textEl: HTMLSpanElement
  private readonly notesBtn: HTMLButtonElement
  private readonly actionBtn: HTMLButtonElement
  private readonly dismissBtn: HTMLButtonElement
  private readonly bar: HTMLDivElement
  private readonly barFill: HTMLDivElement
  /** Dismissed for this launch — until the user starts the update elsewhere (the settings). */
  private dismissed = false

  constructor(
    container: HTMLElement,
    private readonly updates: Updates,
  ) {
    this.root = document.createElement('div')
    this.root.className = 'update-notice'
    this.root.setAttribute('role', 'status')
    this.root.setAttribute('aria-live', 'polite')
    this.root.hidden = true
    this.root.innerHTML = `
      <div class="update-notice-row">
        <span class="update-notice-text"></span>
        <button class="update-notice-link" type="button">What&rsquo;s new</button>
        <button class="primary update-notice-action" type="button"></button>
        <button class="update-notice-dismiss" type="button" aria-label="Dismiss" title="Dismiss until next launch">&times;</button>
      </div>
      <div class="update-notice-bar"><div class="update-notice-bar-fill"></div></div>
    `
    container.appendChild(this.root)

    this.textEl = this.root.querySelector('.update-notice-text')!
    this.notesBtn = this.root.querySelector('.update-notice-link')!
    this.actionBtn = this.root.querySelector('.update-notice-action')!
    this.dismissBtn = this.root.querySelector('.update-notice-dismiss')!
    this.bar = this.root.querySelector('.update-notice-bar')!
    this.barFill = this.root.querySelector('.update-notice-bar-fill')!

    this.notesBtn.addEventListener('click', () => void this.updates.openReleasePage())
    this.actionBtn.addEventListener('click', () => void this.onAction())
    this.dismissBtn.addEventListener('click', () => {
      this.dismissed = true
      this.render(this.updates.current)
    })
    this.updates.subscribe((state) => this.render(state))
  }

  private async onAction(): Promise<void> {
    const { status } = this.updates.current
    if (status === 'installed') await this.updates.restart()
    else await this.updates.install()
  }

  private render(state: UpdateState): void {
    const info = state.info
    const busy = state.status === 'installing'
    const shown = !!info && ['available', 'installing', 'installed', 'install-failed'].includes(state.status)
    if (busy || state.status === 'installed') this.dismissed = false // started from the settings: show how it's going
    this.root.hidden = !shown || this.dismissed
    if (!shown || !info) return
    this.root.dataset.state = state.status === 'install-failed' ? 'error' : state.status

    this.notesBtn.hidden = state.status !== 'available'
    this.dismissBtn.hidden = busy
    this.actionBtn.hidden = busy
    this.bar.hidden = !busy
    this.actionBtn.title = ''

    switch (state.status) {
      case 'available':
        this.textEl.textContent = `Lyrica ${info.latest} is available`
        this.actionBtn.textContent = info.can_install ? 'Update' : 'Get it'
        if (!info.can_install && info.reason) this.actionBtn.title = `${info.reason} Opens the release page.`
        else if (info.kind === 'deb') this.actionBtn.title = 'Your system will ask for your password to install the update.'
        break
      case 'installing': {
        this.textEl.textContent = progressText(state)
        const percent = progressPercent(state)
        this.bar.classList.toggle('indeterminate', percent === null)
        this.barFill.style.width = percent === null ? '' : `${percent}%`
        break
      }
      case 'installed':
        this.textEl.textContent = `Lyrica ${info.latest} is installed`
        this.actionBtn.textContent = 'Restart'
        break
      case 'install-failed':
        this.textEl.textContent = `Update failed: ${state.error}`
        this.actionBtn.textContent = info.can_install ? 'Retry' : 'Get it'
        break
    }
  }
}
