import { detectBarlines, isTauri, omrAvailable, recognisePdfMeasures } from '../../api-client'
import { canvasToPngBytes, renderPdfPage } from '../../pdf-engine'
import type { StaffSystem } from '../../types'
import { PDF_BASE_WIDTH } from './PdfPageDisplay'
import type { PdfTabState } from './tab-state'

/** How a scan reports back while it runs in the background. */
export interface ScanProgress {
  /** False once the tab is closed — the scan then stops and adds nothing. */
  isOpen(): boolean
  /** A progress or result message for the user (shown only while the tab is the active one). */
  report(text: string): void
}

/**
 * Finds a PDF's measures and adds them to the tab's measure points: with
 * Audiveris installed (and a file path to hand it — drag-dropped bytes have
 * none), optical music recognition; otherwise, or if recognition fails or
 * finds nothing, the CV barline scan.
 */
export async function scanPdfMeasures(tab: PdfTabState, progress: ScanProgress): Promise<void> {
  const haveOmr = await omrAvailable().catch(() => false)
  if (haveOmr && tab.path) {
    progress.report('Starting Audiveris to recognise measures…')
    try {
      const boxes = await recognisePdfMeasures(tab.fileHash, tab.path, (p) => {
        if (p.kind === 'page') progress.report(`Recognising measures with Audiveris: page ${p.page} / ${p.pages}…`)
      })
      if (!progress.isOpen()) return
      if (boxes.length > 0) {
        tab.pageView.measures.addPointsFromMeasureBoxes(boxes)
        progress.report(`Audiveris found ${boxes.length} measure(s) across ${tab.pageView.pages} page(s).`)
        return
      }
      console.warn('Audiveris recognised no measures; falling back to the barline scan')
    } catch (e) {
      console.error('Audiveris measure recognition failed; falling back to the barline scan:', e)
    }
    if (!progress.isOpen()) return
  }
  const result = await scanBarlines(tab, progress)
  if (result === null) return
  progress.report(!haveOmr && isTauri() ? `${result} Installing Audiveris makes this more reliable.` : result)
}

/**
 * The CV barline scan (`crates/cv-barline`), page by page. Each page is
 * rendered to its own offscreen canvas, so the user can keep reading while it
 * runs. Returns the result message, or `null` if the tab was closed.
 */
async function scanBarlines(tab: PdfTabState, progress: ScanProgress): Promise<string | null> {
  const pageResults: { page: number; systems: StaffSystem[]; canvasWidth: number; canvasHeight: number }[] = []
  const pageCount = tab.pageView.pages
  for (let page = 0; page < pageCount; page++) {
    if (!progress.isOpen()) return null
    progress.report(`Scanning for barlines: page ${page + 1} / ${pageCount}...`)
    try {
      const canvas = await renderPdfPage(tab.doc, page + 1, PDF_BASE_WIDTH * tab.pageView.getZoom())
      const systems = await detectBarlines(await canvasToPngBytes(canvas))
      pageResults.push({ page, systems, canvasWidth: canvas.width, canvasHeight: canvas.height })
    } catch (e) {
      console.error(`Failed to scan page ${page + 1} for barlines:`, e)
    }
  }

  if (!progress.isOpen()) return null
  tab.pageView.measures.addPointsFromBarlinesAcrossPages(pageResults)
  const count = pageResults.reduce((n, r) => n + r.systems.reduce((m, s) => m + s.barline_xs.length, 0), 0)
  return `Auto-detected ${count} measure(s) across ${pageCount} page(s) — double-check them, the detector isn't always right.`
}
