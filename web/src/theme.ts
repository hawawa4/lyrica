import { icon } from './icons'
import { readStored, writeStored } from './prefs'

export type Theme = 'light' | 'dark' | 'paper'

const THEMES: Theme[] = ['light', 'dark', 'paper']
const STORAGE_KEY = 'lyrica-theme'

function isTheme(value: string | null): value is Theme {
  return THEMES.includes(value as Theme)
}

/** Reads the persisted theme (if any), falling back to 'light'. Call once at startup before first paint. */
export function initTheme(): Theme {
  const stored = readStored(STORAGE_KEY)
  const theme: Theme = isTheme(stored) ? stored : 'light'
  applyTheme(theme)
  return theme
}

export function applyTheme(theme: Theme): void {
  document.documentElement.setAttribute('data-theme', theme)
  writeStored(STORAGE_KEY, theme)
}

export function getTheme(): Theme {
  const current = document.documentElement.getAttribute('data-theme')
  return isTheme(current) ? current : 'light'
}

export const THEME_LABELS: Record<Theme, string> = {
  light: 'Light',
  dark: 'Dark',
  paper: 'Paper',
}

export const THEME_ICONS: Record<Theme, string> = {
  light: icon('light_mode', 18),
  dark: icon('dark_mode', 18),
  paper: icon('paper', 18),
}
