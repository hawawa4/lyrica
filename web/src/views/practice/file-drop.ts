import { isTauri } from '../../api-client'
import { baseName } from '../../util'

export interface DropTarget {
  /** Whether drops are accepted right now (the practice view is showing). */
  accepting(): boolean
  /** Shows or hides the "Drop to open" overlay. */
  showOverlay(visible: boolean): void
  /** Opens a dropped file; `path` only on the desktop (a browser never reveals one). */
  open(bytes: Uint8Array, filename: string, path: string | null): void
}

const OPENABLE = /\.(mscz|mscx|musicxml|mxl|xml|pdf)$/i

/**
 * Opens files dropped onto the window. The desktop gets real paths from the
 * OS (so the file can be reopened from the recent list or a session) and
 * reads them with tauri-plugin-fs; a browser gets bytes through the
 * DataTransfer API. The Tauri packages are imported dynamically, which keeps
 * them out of a browser's startup.
 */
export function installFileDrop(target: DropTarget): void {
  if (isTauri()) {
    void Promise.all([import('@tauri-apps/api/webview'), import('@tauri-apps/plugin-fs')]).then(([{ getCurrentWebview }, { readFile }]) =>
      getCurrentWebview().onDragDropEvent(async (event) => {
        if (!target.accepting()) return
        if (event.payload.type === 'enter' || event.payload.type === 'over') {
          target.showOverlay(true)
          return
        }
        target.showOverlay(false)
        if (event.payload.type !== 'drop') return
        const path = event.payload.paths.find((p) => OPENABLE.test(p)) ?? event.payload.paths[0]
        if (path) target.open(await readFile(path), baseName(path), path)
      }),
    )
    return
  }

  window.addEventListener('dragover', (e) => {
    if (!target.accepting()) return
    e.preventDefault()
    target.showOverlay(true)
  })
  window.addEventListener('dragleave', (e) => {
    if (!target.accepting()) return
    if (e.target === document.documentElement || e.relatedTarget === null) target.showOverlay(false)
  })
  window.addEventListener('drop', async (e) => {
    if (!target.accepting()) return
    e.preventDefault()
    target.showOverlay(false)
    const file = e.dataTransfer?.files[0]
    if (file) target.open(new Uint8Array(await file.arrayBuffer()), file.name, null)
  })
}
