import { version as appVersion } from '../package.json'

/**
 * A per-device cache of the slow-to-derive bytes of a score, so reopening a
 * long one doesn't redo them: the engine-ready `.mscz` (after an old-format
 * conversion or a wide re-flow — a whole extra load and re-save) and its
 * MIDI export (`saveMidi`, the slowest step of all on Android: ~17s for a
 * full-OST score even on a desktop-class CPU).
 *
 * Keyed by the original file's content hash, so an edited file never hits a
 * stale entry, and by the app version, since what's derived depends on the
 * bundled engine and the Rust rewrites (`engine_compat`, `page_layout`) —
 * an update starts the cache over. Lives in IndexedDB (the webview's own
 * storage, which survives restarts); capped at `MAX_ENTRIES`, oldest
 * dropped first. Every failure is swallowed: the cache only ever saves time.
 */

const DB_NAME = 'lyrica-score-cache'
const STORE = 'entries'
const MAX_ENTRIES = 80

/** What's cached about a score. */
export type CachedKind = 'engine-bytes' | 'midi'

/**
 * Bumped whenever the Rust rewrites change what a re-save turns into
 * (`page_layout::relayout`), so entries an older build of the same version
 * cached aren't served.
 */
const LAYOUT_REVISION = 2

/** The page layout engine bytes were made for: the score's own page, or a wide page of this width / height. */
export type CachedLayout = { wideAspect: number | null }

interface Entry {
  key: string
  bytes: Uint8Array
  savedAt: number
}

/**
 * The key `kind` is cached under. Engine bytes are per layout (the wide
 * re-flow changes them); the MIDI is the same in every layout, so it isn't.
 */
export function cacheKey(fileHash: string, layout: CachedLayout, kind: CachedKind): string {
  if (kind === 'midi') return `${appVersion}:${fileHash}:midi`
  const page = layout.wideAspect === null ? 'page' : `wide${layout.wideAspect.toFixed(2)}`
  return `${appVersion}:r${LAYOUT_REVISION}:${fileHash}:${page}:${kind}`
}

let dbPromise: Promise<IDBDatabase> | null = null

function openDb(): Promise<IDBDatabase> {
  dbPromise ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1)
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore(STORE, { keyPath: 'key' })
      store.createIndex('savedAt', 'savedAt')
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  }).catch((e) => {
    dbPromise = null
    throw e
  })
  return dbPromise
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error)
  })
}

export async function cacheGet(key: string): Promise<Uint8Array | null> {
  try {
    const db = await openDb()
    const request = db.transaction(STORE).objectStore(STORE).get(key)
    const entry = await new Promise<Entry | undefined>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result as Entry | undefined)
      request.onerror = () => reject(request.error)
    })
    return entry ? entry.bytes : null
  } catch (e) {
    console.warn('Score cache read failed:', e)
    return null
  }
}

export async function cachePut(key: string, bytes: Uint8Array): Promise<void> {
  try {
    const db = await openDb()
    const tx = db.transaction(STORE, 'readwrite')
    const store = tx.objectStore(STORE)
    store.put({ key, bytes: bytes.slice(), savedAt: Date.now() } satisfies Entry)
    // Trim to the newest MAX_ENTRIES (entries from older app versions go first, being older).
    const countRequest = store.count()
    countRequest.onsuccess = () => {
      let excess = countRequest.result - MAX_ENTRIES
      if (excess <= 0) return
      store.index('savedAt').openCursor().onsuccess = (event) => {
        const cursor = (event.target as IDBRequest<IDBCursorWithValue | null>).result
        if (!cursor || excess-- <= 0) return
        cursor.delete()
        cursor.continue()
      }
    }
    await done(tx)
  } catch (e) {
    console.warn('Score cache write failed:', e)
  }
}
