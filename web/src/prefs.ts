/**
 * Per-machine conveniences kept in browser storage: remembered toggles and
 * levels, and (via `session.ts`) the open files. Every access may fail (a
 * private window, blocked site data), and the app must work without them, so
 * a failed read is "nothing stored" and writes are best-effort.
 *
 * The keys are what earlier versions already wrote — renaming one would
 * silently reset that setting for everyone.
 */

export function readStored(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

export function writeStored(key: string, value: string): void {
  try {
    localStorage.setItem(key, value)
  } catch {
    // Best-effort: the setting just won't survive a restart.
  }
}

function readFlag(key: string, fallback: boolean): boolean {
  const stored = readStored(key)
  return stored === null ? fallback : stored === '1'
}

function writeFlag(key: string, on: boolean): void {
  writeStored(key, on ? '1' : '0')
}

const WIDE_LAYOUT_KEY = 'lyrica.wideLayout'
const METRONOME_VOLUME_KEY = 'lyrica.metronomeVolume'
const MEASURE_MARKERS_KEY = 'lyrica-measure-markers-visible'
const INCLUDE_PDFS_KEY = 'lyrica.libraryIncludePdfs'
const WIDE_ASPECT_KEY = 'lyrica.wideAspect'
const PIECES_DRAWER_KEY = 'lyrica.piecesDrawerOpen'

const DEFAULT_METRONOME_VOLUME = 0.8

/** Whether scores open on the wide page layout — the last choice made with the layout toggle. */
export const loadWideLayoutPref = (): boolean => readFlag(WIDE_LAYOUT_KEY, false)
export const saveWideLayoutPref = (wide: boolean): void => writeFlag(WIDE_LAYOUT_KEY, wide)

/** The wide layout's page width / height — `crates/core/src/page_layout.rs` clamps it to the same range. */
export const DEFAULT_WIDE_ASPECT = 1.6
export const MIN_WIDE_ASPECT = 1.0
export const MAX_WIDE_ASPECT = 2.5

/** How wide the wide layout's page is (width / height), as chosen in the settings. */
export function loadWideAspect(): number {
  const stored = readStored(WIDE_ASPECT_KEY)
  const aspect = stored === null ? NaN : Number(stored)
  return Number.isFinite(aspect) ? Math.min(MAX_WIDE_ASPECT, Math.max(MIN_WIDE_ASPECT, aspect)) : DEFAULT_WIDE_ASPECT
}

export const saveWideAspect = (aspect: number): void => writeStored(WIDE_ASPECT_KEY, String(aspect))

/** Whether a multi-piece score's pieces list is open (it starts closed: the sheet gets the width). */
export const loadPiecesDrawerOpen = (): boolean => readFlag(PIECES_DRAWER_KEY, false)
export const savePiecesDrawerOpen = (open: boolean): void => writeFlag(PIECES_DRAWER_KEY, open)

/** Whether a PDF's measure markers are drawn. */
export const loadMeasureMarkersVisible = (): boolean => readFlag(MEASURE_MARKERS_KEY, true)
export const saveMeasureMarkersVisible = (visible: boolean): void => writeFlag(MEASURE_MARKERS_KEY, visible)

/** Whether the library lists PDFs alongside scores. */
export const loadIncludePdfs = (): boolean => readFlag(INCLUDE_PDFS_KEY, true)
export const saveIncludePdfs = (include: boolean): void => writeFlag(INCLUDE_PDFS_KEY, include)

/** Last-used metronome volume, 0-1. */
export function loadMetronomeVolume(): number {
  const stored = readStored(METRONOME_VOLUME_KEY)
  const volume = stored === null ? NaN : Number(stored)
  return Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : DEFAULT_METRONOME_VOLUME
}

export const saveMetronomeVolume = (volume: number): void => writeStored(METRONOME_VOLUME_KEY, String(volume))
