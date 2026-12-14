import type { DownloadFormat, LibrarySnapshot } from './types'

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

/** Release, von dem Tracks vorhanden sind, aber nicht alle. */
export interface IncompleteRelease {
  releaseId: string
  title: string
  artist: string
  year: string
  type: string
  catalogId: string
  coverFileId?: string
  /** vorhandene Tracks */
  done: number
  total: number
  /** Zeitpunkt des zuletzt geladenen Tracks (ms) */
  lastAt: number
  /** Format der vorhandenen Dateien – fehlende Tracks im selben Format nachladen, sonst lädt alles neu */
  format: DownloadFormat
}

/**
 * Alle angefangenen Releases der Bibliothek: mindestens ein Track vorhanden, aber weniger als die Trackanzahl.
 * Releases ohne bekannte Trackanzahl lassen sich nicht beurteilen und fehlen; ganz verschwundene stehen bei den fehlenden Dateien.
 */
export function incompleteReleases(snap: LibrarySnapshot, index = buildReleaseIndex(snap)): IncompleteRelease[] {
  const out: IncompleteRelease[] = []
  for (const [releaseId, ids] of index) {
    const info = snap.releases[releaseId]
    const total = info?.trackTotal || snap.links?.[releaseId]?.trackTotal || 0
    if (!total) continue
    let done = 0
    let lastAt = 0
    let fallback: { title: string; artist: string } | undefined
    const formats = new Map<DownloadFormat, number>()
    for (const id of ids) {
      const tr = snap.tracks[id]
      if (!tr) continue
      if (tr.releaseId === releaseId) fallback ??= { title: tr.releaseTitle, artist: tr.releaseArtist }
      let have = false
      for (const f of tr.files) {
        if (f.missing) continue
        have = true
        if (f.downloadedAt > lastAt) lastAt = f.downloadedAt
        formats.set(f.format, (formats.get(f.format) ?? 0) + 1)
      }
      if (have) done++
    }
    if (!done || done >= total) continue
    out.push({
      releaseId,
      title: info?.title || fallback?.title || '',
      artist: info?.artist || fallback?.artist || '',
      year: info?.year ?? '',
      type: info?.type ?? '',
      catalogId: info?.catalogId ?? '',
      coverFileId: info?.coverFileId,
      done,
      total,
      lastAt,
      format: [...formats].sort((a, b) => b[1] - a[1])[0][0]
    })
  }
  return out
}
