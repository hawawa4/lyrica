import { adaptScoreForEngine, relayoutScore } from '../../api-client'
import { openScore, upgradeScore, type OpenScoreResult, type ScoreFormat, type ScoreMetadata, type WebMscore } from '../../score-engine'
import { cacheGet, cacheKey, cachePut } from '../../score-cache'

/** A score loaded into webmscore's engine, ready to render. */
export interface LoadedScore {
  score: WebMscore
  metadata: ScoreMetadata
  /** The title as the file itself reported it (empty when it has none). */
  title: string
  /** Exactly the `.mscz` webmscore holds — the timeline's measure layout is read from it. */
  loadedBytes: Uint8Array
}

/**
 * Loads a score into webmscore's engine, ready to render: the whole
 * adapt → open → (re-save → relayout → open) pipeline, shared by opening a
 * file and by re-laying an open one out. `originalBytes` is never modified.
 * `wideAspect` re-flows the pages onto a landscape page that much wider than
 * tall (see `page_layout.rs`); `null` keeps the score's own page.
 * `fallbackTitle` (the file name) titles a MusicXML import that has no title
 * of its own. `onStep` hears about the slow steps, for the loading overlay.
 *
 * With `fileHash` (the original's), a conversion/re-flow's result is cached
 * (`score-cache.ts`), so the next open loads it directly — one engine load
 * instead of load, re-save and load again.
 *
 * Throws if the engine can't open the file.
 */
export async function loadEngineScore(
  originalBytes: Uint8Array,
  format: ScoreFormat,
  wideAspect: number | null,
  fileHash: string | null,
  fallbackTitle: string,
  onStep: (step: string) => void,
): Promise<LoadedScore> {
    const isMusicXml = format !== 'mscz'
    const wide = wideAspect !== null
    const key = fileHash && cacheKey(fileHash, { wideAspect }, 'engine-bytes')
    const cached = key && (await cacheGet(key))
    if (cached) {
      try {
        // Already engine-native (the cache only holds re-saves), so a plain load.
        const result = await openScore(cached.slice())
        return { score: result.score, metadata: result.metadata, title: result.metadata.title, loadedBytes: cached }
      } catch (e) {
        console.warn('Cached score failed to load, loading the original:', e)
      }
    }

    // Score files from newer MuseScore versions get rewritten into a form the
    // engine understands first (it would otherwise silently drop e.g. every
    // key signature). In-memory only; hashing/pieces still use the original.
    // MusicXML isn't a MuseScore archive, so there's nothing to rewrite — the
    // engine imports it natively, and the re-save below produces a native file.
    let engineBytes: Uint8Array = originalBytes
    if (!isMusicXml) {
      try {
        engineBytes = await adaptScoreForEngine(originalBytes)
      } catch (e) {
        console.error('Failed to adapt score for the engine, loading it as-is:', e)
      }
    }
    // openScore detaches the buffer it's given; the timeline needs a copy of
    // what was loaded.
    let loadedBytes: Uint8Array = engineBytes
    let result: OpenScoreResult = await openScore(engineBytes.slice(), format)
    const firstMetadata: ScoreMetadata = result.metadata

    // Upgrading is purely an in-memory re-save inside webmscore's own engine
    // (to the format version it natively works with) — it never touches the
    // user's original file on disk (upgradeScore's return value is only ever
    // persisted into this app's own cache, keyed by the *original* file's
    // hash). Nothing for the user to decide here, so no confirmation prompt.
    // `loadedBytes` must stay exactly what webmscore ends up holding (the
    // upgraded re-save, if any) — the timeline reads its measure layout from
    // it, so it has to describe the score the positions/MIDI came from.
    //
    // The wide layout always goes through the re-save: the engine ignores the
    // page size stored in files from MuseScore 4.1+ (`fileVersion` 450), but
    // honours it in its own re-save (which is 400) — so the page is widened
    // in the re-saved bytes, never in the original's.
    //
    // Every re-save is re-laid-out before it's loaded again: the wide page if
    // asked for, a title for a MusicXML import whose credits left it without
    // one (`score_frames::ensure_title_frame`), and a page per piece.
    if (result.needsUpgrade || wide) {
      onStep(
        wide ? 'Re-flowing pages…' : isMusicXml ? 'Importing MusicXML…' : 'Converting from an older MuseScore format…',
      )
      let upgradedBytes = await upgradeScore(result.score)
      result.score.destroy()
      try {
        const title = isMusicXml ? firstMetadata.title.trim() || fallbackTitle : null
        upgradedBytes = await relayoutScore(upgradedBytes, { wideAspect, title })
      } catch (e) {
        console.error('Failed to re-lay the score out, loading it as-is:', e)
      }
      loadedBytes = upgradedBytes
      result = await openScore(upgradedBytes.slice())
      if (key) void cachePut(key, upgradedBytes)
    }

    return { score: result.score, metadata: result.metadata, title: firstMetadata.title, loadedBytes }
}
