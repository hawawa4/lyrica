import { version as appVersion } from '../../package.json'
import { isTauri } from '../api-client'
import { icon } from '../icons'
import { DEFAULT_WIDE_ASPECT, loadWideAspect, MAX_WIDE_ASPECT, MIN_WIDE_ASPECT, saveWideAspect } from '../prefs'
import { applyTheme, getTheme, THEME_ICONS, THEME_LABELS, type Theme } from '../theme'
import { progressPercent, progressText, type Updates, type UpdateState } from '../updates'

/**
 * The settings screen (`#/settings`, opened from the settings button in the
 * top-right corner): the theme, the wide layout's page width, and looking
 * for / installing updates. Everything applies as it's changed — there's no
 * Save. A changed page width reaches open scores when the practice view is
 * shown again (`PracticeView.setVisible`).
 */
export class SettingsView {
  readonly root: HTMLDivElement
  private readonly themeButtons = new Map<Theme, HTMLButtonElement>()
  private readonly aspectInput: HTMLInputElement
  private readonly aspectValue: HTMLOutputElement
  private readonly aspectPreview: HTMLDivElement
  private readonly aspectReset: HTMLButtonElement
  private readonly updateHeadline: HTMLSpanElement
  private readonly updateDetail: HTMLSpanElement
  private readonly checkBtn: HTMLButtonElement
  private readonly installBtn: HTMLButtonElement
  private readonly notesBtn: HTMLButtonElement
  private readonly updateBar: HTMLDivElement
  private readonly updateBarFill: HTMLDivElement
  private onBackCallback: (() => void) | null = null

  constructor(
    container: HTMLElement,
    private readonly updates: Updates,
  ) {
    this.root = document.createElement('div')
    this.root.className = 'settings-view'
    this.root.innerHTML = `
      <header class="settings-header">
        <button id="settings-back-btn" class="tool-btn" type="button" title="Back (Esc)">${icon('arrow_back', 18)}<span>Back</span></button>
        <h1 class="settings-title">Settings</h1>
      </header>
      <div class="settings-body">
        <section class="settings-card" aria-labelledby="settings-appearance">
          <h2 id="settings-appearance" class="sidebar-section-title">Appearance</h2>
          <div class="settings-row">
            <div class="settings-label">
              <span>Theme</span>
              <span class="settings-hint">Paper tints the sheet like a printed page.</span>
            </div>
            <div id="settings-theme" class="tool-group" role="radiogroup" aria-label="Theme"></div>
          </div>
        </section>

        <section id="settings-layout" class="settings-card" aria-labelledby="settings-layout-title">
          <h2 id="settings-layout-title" class="sidebar-section-title">Wide layout</h2>
          <div class="settings-row settings-row-wrap">
            <div class="settings-label">
              <span>Page width</span>
              <span class="settings-hint">How wide the page is when a score is re-flowed with the wide layout button. Narrower puts fewer measures on a line, each drawn bigger.</span>
            </div>
            <div class="aspect-control">
              <div class="aspect-preview" aria-hidden="true"><div class="aspect-page"></div></div>
              <div class="aspect-slider">
                <input id="settings-aspect" class="slider" type="range" min="${MIN_WIDE_ASPECT}" max="${MAX_WIDE_ASPECT}" step="0.1" aria-label="Wide page width" />
                <div class="aspect-scale"><span>Narrower</span><output id="settings-aspect-value"></output><span>Wider</span></div>
              </div>
              <button id="settings-aspect-reset" class="tool-btn" type="button" title="Back to the default width">Reset</button>
            </div>
          </div>
        </section>

        <section id="settings-updates" class="settings-card" aria-labelledby="settings-updates-title">
          <h2 id="settings-updates-title" class="sidebar-section-title">Updates</h2>
          <div class="settings-row settings-row-wrap">
            <div class="settings-label" role="status" aria-live="polite">
              <span id="settings-update-headline"></span>
              <span id="settings-update-detail" class="settings-hint"></span>
            </div>
            <div class="settings-actions">
              <button id="settings-notes-btn" class="tool-btn" type="button">What&rsquo;s new</button>
              <button id="settings-check-btn" type="button">${icon('refresh', 18)}<span>Check for updates</span></button>
              <button id="settings-install-btn" class="primary" type="button"></button>
            </div>
          </div>
          <div class="update-notice-bar" hidden><div class="update-notice-bar-fill"></div></div>
        </section>

        <p class="settings-version">Lyrica ${appVersion}</p>
      </div>
    `
    container.appendChild(this.root)
    const q = <T extends Element>(selector: string): T => this.root.querySelector<T>(selector)!

    q('#settings-back-btn').addEventListener('click', () => this.onBackCallback?.())
    this.root.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') this.onBackCallback?.()
    })

    // ---- theme
    const themeGroup = q<HTMLDivElement>('#settings-theme')
    for (const theme of Object.keys(THEME_LABELS) as Theme[]) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'seg-btn theme-seg'
      btn.setAttribute('role', 'radio')
      btn.innerHTML = `${THEME_ICONS[theme]}<span>${THEME_LABELS[theme]}</span>`
      btn.addEventListener('click', () => {
        applyTheme(theme)
        this.syncTheme()
      })
      this.themeButtons.set(theme, btn)
      themeGroup.appendChild(btn)
    }

    // ---- wide layout (a desktop feature: the re-flow is done by the Rust side)
    q<HTMLElement>('#settings-layout').hidden = !isTauri()
    this.aspectInput = q('#settings-aspect')
    this.aspectValue = q('#settings-aspect-value')
    this.aspectPreview = q('.aspect-page')
    this.aspectReset = q('#settings-aspect-reset')
    this.aspectInput.addEventListener('input', () => this.setAspect(Number(this.aspectInput.value)))
    this.aspectReset.addEventListener('click', () => this.setAspect(DEFAULT_WIDE_ASPECT))

    // ---- updates
    this.updateHeadline = q('#settings-update-headline')
    this.updateDetail = q('#settings-update-detail')
    this.checkBtn = q('#settings-check-btn')
    this.installBtn = q('#settings-install-btn')
    this.notesBtn = q('#settings-notes-btn')
    this.updateBar = q('.update-notice-bar')
    this.updateBarFill = q('.update-notice-bar-fill')
    this.checkBtn.addEventListener('click', () => void this.updates.check())
    this.notesBtn.addEventListener('click', () => void this.updates.openReleasePage())
    this.installBtn.addEventListener('click', () => {
      if (this.updates.current.status === 'installed') void this.updates.restart()
      else void this.updates.install()
    })
    this.updates.subscribe((state) => this.renderUpdates(state))
  }

  /** The back button (and Escape) — where "back" goes is the router's business. */
  onBack(callback: () => void): void {
    this.onBackCallback = callback
  }

  setVisible(visible: boolean): void {
    this.root.hidden = !visible
    if (!visible) return
    // Settings can change elsewhere too (the theme is per-device storage), so show what's current each time.
    this.syncTheme()
    this.showAspect(loadWideAspect())
    this.root.querySelector<HTMLButtonElement>('#settings-back-btn')!.focus({ preventScroll: true })
  }

  private syncTheme(): void {
    const current = getTheme()
    for (const [theme, btn] of this.themeButtons) {
      btn.classList.toggle('active', theme === current)
      btn.setAttribute('aria-checked', String(theme === current))
    }
  }

  private setAspect(aspect: number): void {
    const clamped = Math.min(MAX_WIDE_ASPECT, Math.max(MIN_WIDE_ASPECT, Math.round(aspect * 10) / 10))
    saveWideAspect(clamped)
    this.showAspect(clamped)
  }

  private showAspect(aspect: number): void {
    this.aspectInput.value = String(aspect)
    this.aspectValue.textContent = `${aspect.toFixed(1)} : 1`
    this.aspectPreview.style.aspectRatio = String(aspect)
    this.aspectReset.disabled = Math.abs(aspect - DEFAULT_WIDE_ASPECT) < 1e-6
  }

  private renderUpdates(state: UpdateState): void {
    const section = this.root.querySelector<HTMLElement>('#settings-updates')!
    section.hidden = !this.updates.supported
    if (!this.updates.supported) return
    const info = state.info
    const busy = state.status === 'checking' || state.status === 'installing'

    this.checkBtn.disabled = busy
    this.checkBtn.hidden = state.status === 'installed'
    this.notesBtn.hidden = !info?.available
    this.installBtn.hidden = !info?.available || state.status === 'installing'
    this.installBtn.title = ''
    this.updateBar.hidden = state.status !== 'installing'

    let headline = `You have Lyrica ${appVersion}`
    let detail = 'Lyrica looks for a new version once each time it starts.'
    switch (state.status) {
      case 'checking':
        detail = 'Checking for updates…'
        break
      case 'current':
        headline = `Lyrica ${appVersion} is the latest version`
        detail = 'You’re up to date.'
        break
      case 'check-failed':
        detail = `Couldn’t check for updates: ${state.error}`
        break
      case 'available':
      case 'install-failed':
        headline = `Lyrica ${info!.latest} is available`
        detail =
          state.status === 'install-failed'
            ? `The update failed: ${state.error}`
            : info!.can_install
              ? `You have ${appVersion}.${info!.kind === 'deb' ? ' Your system will ask for your password to install it.' : ''}`
              : `${info!.reason ?? 'This copy can’t update itself.'} Get it from the release page.`
        this.installBtn.innerHTML = info!.can_install
          ? `${icon('download', 18)}<span>${state.status === 'install-failed' ? 'Retry' : `Update to ${info!.latest}`}</span>`
          : '<span>Get it</span>'
        break
      case 'installing': {
        headline = `Updating to Lyrica ${info!.latest}`
        detail = progressText(state)
        const percent = progressPercent(state)
        this.updateBar.classList.toggle('indeterminate', percent === null)
        this.updateBarFill.style.width = percent === null ? '' : `${percent}%`
        break
      }
      case 'installed':
        headline = `Lyrica ${info!.latest} is installed`
        detail = 'Restart Lyrica to start using it.'
        this.installBtn.hidden = false
        this.installBtn.innerHTML = `${icon('refresh', 18)}<span>Restart now</span>`
        break
    }
    this.updateHeadline.textContent = headline
    this.updateDetail.textContent = detail
  }
}
