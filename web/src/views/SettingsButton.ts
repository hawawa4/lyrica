import { icon } from '../icons'
import type { Updates } from '../updates'

/**
 * The settings cog, always in the window's top-right corner whatever screen
 * is showing (zen mode included), so the settings are one click away from
 * anywhere. Each screen's header leaves room for it (`--corner-button-space`
 * in app.css). A dot on it says an update is waiting.
 */
export class SettingsButton {
  readonly el: HTMLButtonElement

  constructor(container: HTMLElement, updates: Updates, onClick: () => void) {
    this.el = document.createElement('button')
    this.el.type = 'button'
    this.el.className = 'icon-btn settings-corner-btn'
    this.el.innerHTML = `${icon('settings', 22)}<span class="settings-badge" hidden></span>`
    this.el.addEventListener('click', onClick)
    container.appendChild(this.el)

    const badge = this.el.querySelector<HTMLSpanElement>('.settings-badge')!
    updates.subscribe((state) => {
      const waiting = state.status === 'available' || state.status === 'installed'
      badge.hidden = !waiting
      this.setLabel(waiting ? `Settings — Lyrica ${state.info?.latest} is ${state.status === 'installed' ? 'installed' : 'available'}` : 'Settings')
    })
  }

  /** Pressed while the settings are open (a second click goes back). */
  setOpen(open: boolean): void {
    this.el.classList.toggle('active', open)
    this.el.setAttribute('aria-pressed', String(open))
  }

  private setLabel(label: string): void {
    this.el.title = label
    this.el.setAttribute('aria-label', label)
  }
}
