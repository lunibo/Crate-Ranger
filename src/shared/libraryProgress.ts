import type { LibrarySnapshot } from './types'

/** Track-IDs der Bibliothek, die zu einem Release gehören – direkt gespeichert oder über ein anderes Release (z.B. Single). */
export function releaseTrackIds(snap: LibrarySnapshot, releaseId: string): string[] {
  const ids = new Set(snap.links?.[releaseId]?.trackIds ?? [])
  for (const t of Object.values(snap.tracks)) {
    if (t.releaseId === releaseId || t.files.some((f) => f.releaseId === releaseId)) ids.add(t.trackId)
  }
  return [...ids]
}

/** Release-ID → Track-IDs für alle Releases auf einmal (gleiche Zuordnung wie `releaseTrackIds`). */
export function buildReleaseIndex(snap: LibrarySnapshot): Map<string, Set<string>> {
  const idx = new Map<string, Set<string>>()
  const add = (releaseId: string, trackId: string): void => {
    let set = idx.get(releaseId)
    if (!set) idx.set(releaseId, (set = new Set()))
    set.add(trackId)
  }
  for (const [releaseId, link] of Object.entries(snap.links ?? {})) for (const id of link.trackIds) add(releaseId, id)
  for (const t of Object.values(snap.tracks)) {
    add(t.releaseId, t.trackId)
    for (const f of t.files) if (f.releaseId) add(f.releaseId, t.trackId)
  }
  return idx
}

/**
 * Anzahl vorhandener (nicht fehlender) Tracks eines Releases und dessen Trackanzahl.
 * Mit `index` (aus `buildReleaseIndex`) ohne Durchlauf über die ganze Bibliothek.
 */
export function releaseProgress(
  snap: LibrarySnapshot,
  releaseId: string,
  total?: number,
  index?: Map<string, Set<string>>
): { done: number; total: number } {
  const ids = index ? (index.get(releaseId) ?? []) : releaseTrackIds(snap, releaseId)
  let done = 0
  for (const id of ids) if (snap.tracks[id]?.files.some((f) => !f.missing)) done++
  return { done, total: total ?? (snap.releases[releaseId]?.trackTotal || snap.links?.[releaseId]?.trackTotal || 0) }
}
