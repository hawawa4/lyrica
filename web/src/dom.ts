/** Toggle-button "on" state: the tonal `.active` highlight plus the matching ARIA state. */
export function setPressed(el: HTMLElement, on: boolean): void {
  el.classList.toggle('active', on)
  el.setAttribute('aria-pressed', String(on))
}

/** Whether a key event's target is somewhere the user types (so single-letter shortcuts must leave it alone). */
export function isTextEntry(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  return target.isContentEditable || target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT'
}
