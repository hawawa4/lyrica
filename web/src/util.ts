/** A caught value's message, for showing to the user. */
export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/** The last segment of a file path (either separator). */
export function baseName(path: string): string {
  return path.split(/[/\\]/).filter(Boolean).pop() ?? path
}

/**
 * Index of the last of `times` (ascending) at or before `ms` — "which
 * measure is playing at `ms`". 0 when `ms` is before the first; -1 only when
 * `times` is empty.
 */
export function indexAtOrBefore(times: readonly number[], ms: number): number {
  if (times.length === 0) return -1
  let index = 0
  while (index + 1 < times.length && times[index + 1] <= ms) index++
  return index
}
