import { createWriteStream, existsSync } from 'node:fs'
import { isPreRelease } from '@shared/release'
import { formatDateTime, t } from '../i18n'
import { copyFile, mkdir, rename, rm, stat } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { JobStatus, Settings } from '@shared/types'
import { FORMAT_EXT } from '@shared/types'
import { ApiError, type SoundScoutApi } from '../api/client'
import type { LibraryStore } from '../library/store'
import { coverForEmbedding, ensureCoverFile } from './cover'
import type { MetadataService } from './metadata'
import { buildTrackPath } from './paths'
import type { QueueJob, ResumeInfo } from './queue'
import { tags } from './tags'

export interface WorkerContext {
  signal: AbortSignal
  setStatus(status: JobStatus): void
  progress(loaded: number, total: number): void
  /** Merkt sich Link und angefangene Datei, damit ein angehaltener Download fortgesetzt werden kann */
  setResume?(info: ResumeInfo | undefined): void
  /** Wird der Job gerade pausiert (statt abgebrochen)? Dann bleibt die angefangene Datei liegen. */
  pausing?(): boolean
}

export interface WorkerResult {
  status: 'done' | 'copied' | 'skipped'
  path: string
}

export interface DownloaderDeps {
  api: SoundScoutApi
  metadata: MetadataService
  library: LibraryStore
  settings: () => Settings
}

interface EncodingResponse {
  SignedURL: string
  Expires: string
  Filename: string
}

const ALLOWED_DOWNLOAD_HOSTS = new Set(['storage.googleapis.com'])

/** Lädt einen Track herunter, taggt ihn, legt cover.jpg an und trägt ihn in die Bibliothek ein. */
export async function downloadTrack(deps: DownloaderDeps, job: QueueJob, ctx: WorkerContext): Promise<WorkerResult> {
  const { api, metadata, library } = deps
  const settings = deps.settings()
  const ext = FORMAT_EXT[job.format]

  ctx.setStatus('preparing')
  // Datei eines anderen Releases (z.B. Single), die für dieses Release kopiert und neu getaggt wird
  let copySource: string | null = null
  if (settings.skipExisting && !job.force) {
    const here = library.existingFile(job.trackId, job.format, job.releaseId)
    if (here) return { status: 'skipped', path: here.path }
    const existing = library.existingFile(job.trackId, job.format)
    if (existing) {
      if (!settings.copyToAllReleases) {
        // Track schon von einem anderen Release vorhanden → diesem Release nur zuordnen
        library.linkRelease(job.releaseId, [job.trackId])
        return { status: 'skipped', path: existing.path }
      }
      copySource = existing.path
    }
  }

  const { meta, row } = await metadata.trackMeta(job.trackId, job.releaseId)
  if (isPreRelease(row.ReleaseDate)) {
    // Kein Encoding-Aufruf vor Release-Tag (zählt nicht aufs Kontingent, wird von SoundScout ohnehin abgelehnt)
    throw Object.assign(new Error(t('errors.preRelease', { date: formatDateTime(row.ReleaseDate!) })), { code: 'prerelease', status: 409 })
  }
  if (copySource) {
    // Release nicht im Katalog des Tracks gefunden → Metadaten gehören zu einem Release, das schon vorhanden ist
    const already = library.existingFile(job.trackId, job.format, meta.releaseId)
    if (already) return { status: 'skipped', path: already.path }
  }
  const target = buildTrackPath(settings.downloadRoot, settings.pathTemplate, meta, ext)
  const dir = dirname(target)

  const register = async (path: string): Promise<void> => {
    const st = await stat(path)
    library.upsertRelease({
      releaseId: meta.releaseId,
      title: meta.releaseTitle,
      artist: meta.releaseArtist,
      year: meta.year,
      catalogId: meta.catalogId,
      type: meta.releaseType,
      trackTotal: meta.trackTotal,
      coverFileId: meta.coverFileId
    })
    library.addFile(
      {
        trackId: meta.trackId,
        releaseId: meta.releaseId,
        title: meta.version ? `${meta.title} (${meta.version})` : meta.title,
        artist: meta.artistsTitle,
        artists: meta.artistRefs,
        releaseTitle: meta.releaseTitle,
        releaseArtist: meta.releaseArtist,
        trackNumber: meta.trackNumber
      },
      { format: job.format, path, size: st.size, downloadedAt: Date.now() }
    )
  }

  /** Vorhandene Datei in den Ordner dieses Releases kopieren und mit dessen Metadaten + Cover taggen. */
  const copyForRelease = async (source: string): Promise<void> => {
    ctx.setStatus('tagging')
    await mkdir(dir, { recursive: true })
    const partial = join(dir, `${basename(target, extname(target))}.partial.${ext}`)
    try {
      await copyFile(source, partial)
      const cover = await coverForEmbedding(api, meta.releaseId)
      // Ohne Release-Cover (offline o.ä.) bleibt das vorhandene Bild erhalten
      await tags.write(partial, meta, cover, !!cover)
      if (settings.saveCoverFile) await ensureCoverFile(dir, cover ?? (await tags.picture(partial)), api, meta.releaseId)
      if (existsSync(target)) await rm(target, { force: true })
      await rename(partial, target)
    } catch (e) {
      await rm(partial, { force: true }).catch(() => undefined)
      throw e
    }
    await register(target)
  }

  // Datei liegt schon am Zielort (z.B. Index gelöscht) → nur registrieren, kein Download-Kontingent verbrauchen
  if (settings.skipExisting && !job.force && existsSync(target)) {
    try {
      const ids = await tags.ids(target)
      if (ids?.trackId === job.trackId && (!ids.releaseId || ids.releaseId === meta.releaseId)) {
        await register(target)
        return { status: 'skipped', path: target }
      }
    } catch {
      /* unlesbar → neu laden */
    }
  }

  if (copySource) {
    await copyForRelease(copySource)
    return { status: 'copied', path: target }
  }

  /** Neuer signierter Download-Link (Encoding-Aufruf – der zählt bei SoundScout als Download). */
  const newLink = async (): Promise<{ url: string; expires: number }> => {
    const enc = await api.get<EncodingResponse>(`/release/${meta.releaseId}/track/${meta.trackId}/encoding`, {
      format: job.format
    })
    const expires = Date.parse(enc.Expires)
    return { url: enc.SignedURL, expires: Number.isNaN(expires) ? Date.now() + 5 * 60_000 : expires }
  }

  await mkdir(dir, { recursive: true })
  const partial = join(dir, `${basename(target, extname(target))}.partial.${ext}`)
  // Angehaltener Download mit anderem Ziel (Ordnerstruktur geändert) → alte angefangene Datei verwerfen
  if (job.resume && job.resume.partial !== partial) await rm(job.resume.partial, { force: true }).catch(() => undefined)
  try {
    await transfer(
      { fetch: (u, init) => api.fetchAbsolute(checkDownloadHost(u), init, 'download'), newLink },
      partial,
      job.resume?.partial === partial ? job.resume : undefined,
      ctx
    )
  } catch (e) {
    // Pausiert: angefangene Datei behalten, beim Fortsetzen geht es dort weiter
    if (!ctx.pausing?.()) await rm(partial, { force: true }).catch(() => undefined)
    throw e
  }

  try {
    ctx.setStatus('tagging')
    const embedded = await tags.picture(partial)
    const forEmbed = embedded ? null : await coverForEmbedding(api, meta.releaseId)
    await tags.write(partial, meta, forEmbed)
    if (settings.saveCoverFile) await ensureCoverFile(dir, embedded ?? forEmbed, api, meta.releaseId)

    if (existsSync(target)) await rm(target, { force: true })
    await rename(partial, target)
    await register(target)
    return { status: 'done', path: target }
  } catch (e) {
    await rm(partial, { force: true }).catch(() => undefined)
    throw e
  }
}

function checkDownloadHost(raw: string): string {
  const url = new URL(raw)
  if (url.protocol !== 'https:' || !ALLOWED_DOWNLOAD_HOSTS.has(url.hostname)) {
    throw new Error(t('errors.unexpectedDownloadHost', { host: url.hostname }))
  }
  return url.toString()
}

export interface TransferDeps {
  fetch(url: string, init: RequestInit): Promise<Response>
  newLink(): Promise<{ url: string; expires: number }>
}

/** Gespeicherte Links nur verwenden, wenn sie noch mindestens so lange gelten */
const LINK_MARGIN_MS = 60_000
/** Antworten, mit denen ein gespeicherter (abgelaufener) Link abgelehnt wird */
const LINK_REJECTED = new Set([400, 401, 403, 404, 410])

const fileSize = (p: string): Promise<number> => stat(p).then((s) => s.size, () => 0)
const discard = (res: Response): void => void res.body?.cancel().catch(() => undefined)

/**
 * Liefert der Server bei einer Range-Anfrage wirklich die Fortsetzung derselben Datei?
 * Geprüft über Startposition, Gesamtgröße und ETag – sonst wird von vorn geladen.
 */
function continuesFile(res: Response, info: ResumeInfo, offset: number): { total: number } | null {
  if (res.status !== 206) return null
  const m = /^bytes (\d+)-\d+\/(\d+|\*)$/i.exec(res.headers.get('content-range') ?? '')
  if (!m || Number(m[1]) !== offset) return null
  const total = m[2] === '*' ? 0 : Number(m[2])
  const etag = res.headers.get('etag') ?? undefined
  if (info.etag && etag && etag !== info.etag) return null
  if (info.total && total && total !== info.total) return null
  const confirmed = (!!info.etag && etag === info.etag) || (!!info.total && total === info.total)
  return confirmed ? { total: total || offset + (Number(res.headers.get('content-length')) || 0) } : null
}

/**
 * Lädt die Datei nach `partial`. Ein angehaltener Download wird per HTTP-Range fortgesetzt, ein noch gültiger
 * gespeicherter Link weiterverwendet (spart einen Encoding-Aufruf). Danach gilt die Datei nicht mehr als
 * fortsetzbar – beim Taggen wird sie verändert.
 */
export async function transfer(deps: TransferDeps, partial: string, saved: ResumeInfo | undefined, ctx: WorkerContext): Promise<void> {
  let info: ResumeInfo = saved ? { ...saved, partial } : { partial }
  // Ohne Merkmal (ETag/Größe) lässt sich eine angefangene Datei nicht sicher fortsetzen
  let offset = info.etag || info.total ? await fileSize(partial) : 0

  const refreshLink = async (): Promise<void> => {
    const link = await deps.newLink()
    info = { ...info, url: link.url, expires: link.expires }
    ctx.setResume?.(info)
  }
  const get = (from: number): Promise<Response> =>
    deps.fetch(info.url!, { signal: ctx.signal, headers: from ? { Range: `bytes=${from}-` } : undefined })

  const reused = !!info.url && (info.expires ?? 0) - Date.now() > LINK_MARGIN_MS
  if (!reused) await refreshLink()
  ctx.signal.throwIfAborted() // pausiert, während der Link geholt wurde → Link ist gespeichert
  ctx.setStatus('downloading')
  let res = await get(offset)
  if (reused && LINK_REJECTED.has(res.status)) {
    discard(res)
    await refreshLink()
    res = await get(offset)
  }
  let total: number
  const resumed = offset ? continuesFile(res, info, offset) : null
  if (resumed) {
    total = resumed.total
  } else {
    if (offset && (res.status === 206 || res.status === 416)) {
      // Andere Datei oder schon vollständig → von vorn
      discard(res)
      res = await get(0)
    }
    offset = 0
    total = Number(res.headers.get('content-length')) || 0
  }
  if (!res.ok || !res.body) throw new ApiError(t('errors.downloadFailedHttp', { status: res.status }), res.status, 'download.http')
  info = { ...info, etag: res.headers.get('etag') ?? (resumed ? info.etag : undefined), total: total || undefined }
  ctx.setResume?.(info)

  let loaded = offset
  let lastReport = 0
  ctx.progress(loaded, total)
  const counter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      loaded += chunk.length
      const now = Date.now()
      if (now - lastReport > 200) {
        lastReport = now
        ctx.progress(loaded, total)
      }
      cb(null, chunk)
    }
  })
  await pipeline(Readable.fromWeb(res.body as never), counter, createWriteStream(partial, { flags: offset ? 'a' : 'w' }), { signal: ctx.signal })
  ctx.progress(loaded, total || loaded)
  // Ab hier wird die Datei getaggt (verändert) – nicht mehr fortsetzen, aber den Link behalten
  ctx.setResume?.({ partial, url: info.url, expires: info.expires })
  if (total && loaded !== total) {
    throw Object.assign(new Error(t('errors.incompleteDownload', { loaded, total })), { code: 'transfer.incomplete' })
  }
}
