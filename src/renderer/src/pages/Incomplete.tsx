import { memo, useDeferredValue, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import type { DownloadFormat, LibraryRefreshProgress, LibraryTrack } from '@shared/types'
import { FORMAT_LABEL } from '@shared/types'
import type { IncompleteRelease } from '@shared/libraryProgress'
import { releaseCover, type TrackLite } from '../lib/api'
import { fmtBytes, fmtDay, fmtNumber } from '../lib/format'
import { locale } from '../lib/i18n'
import {
  downloadRelease, downloadReleases, downloadTracks, incompleteReleases, openJobsByRelease, toast,
  useDownloads, useHiddenIncomplete, useLibrary, useSettings
} from '../lib/stores'
import { Cover, Empty } from '../components/Common'
import { ArtistLinks, TrackLink } from '../components/ArtistLinks'
import { IconAlert, IconDownload, IconFolder, IconRefresh, IconX } from '../components/Icons'

type Sort = 'complete' | 'recent' | 'artist'
const PAGE = 50

function libToTrack(t: LibraryTrack): TrackLite {
  return {
    trackId: t.trackId, releaseId: t.releaseId, title: t.title, version: '', artistsTitle: t.artist, artists: t.artists ?? [],
    releaseTitle: t.releaseTitle, releaseArtist: t.releaseArtist, releaseDate: '', releaseType: '', coverFileId: '',
    duration: 0, bpm: 0, genres: [], tags: [], creatorSafe: false, explicit: false, favorite: false, brand: '', trackNumber: t.trackNumber, preRelease: false
  }
}

/** Lädt Tracks neu, deren Dateien fehlen – ins Release und Format der verschwundenen Datei. */
async function redownloadMissing(tracks: LibraryTrack[]): Promise<void> {
  const byFormat = new Map<DownloadFormat, TrackLite[]>()
  for (const tr of tracks) {
    const file = tr.files[0]
    if (!file) continue
    const list = byFormat.get(file.format) ?? []
    list.push({ ...libToTrack(tr), releaseId: file.releaseId ?? tr.releaseId })
    byFormat.set(file.format, list)
  }
  for (const [format, list] of byFormat) await downloadTracks(list, format)
}

const sorters: Record<Sort, (a: IncompleteRelease, b: IncompleteRelease) => number> = {
  // Fast fertige zuerst: meist abgebrochene Downloads – einzelne Tracks aus großen Compilations landen hinten
  complete: (a, b) => b.done / b.total - a.done / a.total || (a.total - a.done) - (b.total - b.done) || b.lastAt - a.lastAt,
  recent: (a, b) => b.lastAt - a.lastAt,
  artist: (a, b) => a.artist.localeCompare(b.artist, locale()) || a.title.localeCompare(b.title, locale())
}

/** Tab „Unvollständig“: angefangene Releases, Dateien, die auf der Platte fehlen, und Bibliotheks-Werkzeuge. */
export function IncompleteView() {
  const { t } = useTranslation()
  const snap = useLibrary((s) => s.snap)
  const hidden = useHiddenIncomplete((s) => s.ids)
  const [query, setQuery] = useState('')
  const filter = useDeferredValue(query.trim().toLowerCase())
  const [type, setType] = useState('')
  const [sort, setSort] = useState<Sort>('complete')
  const [showHidden, setShowHidden] = useState(false)
  const [limit, setLimit] = useState(PAGE)
  const [confirmAll, setConfirmAll] = useState(false)
  const [queueing, setQueueing] = useState<{ done: number; total: number } | null>(null)

  const all = incompleteReleases(snap)
  const types = useMemo(() => [...new Set(all.map((r) => r.type).filter(Boolean))].sort(), [all])
  const hiddenCount = useMemo(() => all.filter((r) => hidden.has(r.releaseId)).length, [all, hidden])
  const list = useMemo(
    () =>
      all
        .filter((r) => hidden.has(r.releaseId) === showHidden)
        .filter((r) => !type || r.type === type)
        .filter((r) => !filter || [r.title, r.artist, r.catalogId].some((x) => x.toLowerCase().includes(filter)))
        .sort(sorters[sort]),
    [all, hidden, showHidden, type, filter, sort]
  )
  useEffect(() => setLimit(PAGE), [filter, type, sort, showHidden])
  const missingTracks = list.reduce((n, r) => n + r.total - r.done, 0)

  const queueAll = async (): Promise<void> => {
    setConfirmAll(false)
    const targets = list.map((r) => ({ releaseId: r.releaseId, format: r.format }))
    setQueueing({ done: 0, total: targets.length })
    try {
      await downloadReleases(targets, (done) => setQueueing({ done, total: targets.length }))
    } finally {
      setQueueing(null)
    }
  }

  return (
    <>
      <LibraryTools />
      <p className="muted tab-hint">{t('incomplete.hint')}</p>
      <div className="actions">
        <input className="input" placeholder={t('incomplete.filter')} value={query} onChange={(e) => setQuery(e.target.value)} />
        <select className="select" value={type} onChange={(e) => setType(e.target.value)} aria-label={t('incomplete.type')}>
          <option value="">{t('incomplete.allTypes')}</option>
          {types.map((x) => <option key={x} value={x}>{t(`releaseType.${x}`, { defaultValue: x })}</option>)}
        </select>
        <select className="select" value={sort} onChange={(e) => setSort(e.target.value as Sort)} aria-label={t('incomplete.sort')}>
          <option value="complete">{t('incomplete.sortComplete')}</option>
          <option value="recent">{t('incomplete.sortRecent')}</option>
          <option value="artist">{t('incomplete.sortArtist')}</option>
        </select>
        {(hiddenCount > 0 || showHidden) && (
          <button className="btn btn-ghost" onClick={() => setShowHidden((v) => !v)}>
            {showHidden ? t('incomplete.backToList') : t('incomplete.showHidden', { count: hiddenCount })}
          </button>
        )}
        {!showHidden && list.length > 0 && (
          <button className="btn btn-secondary push-right" disabled={!!queueing} onClick={() => setConfirmAll(true)}>
            <IconDownload size={16} />
            {queueing ? t('incomplete.queueing', { done: queueing.done, total: queueing.total }) : t('incomplete.downloadAll', { tracks: fmtNumber(missingTracks) })}
          </button>
        )}
      </div>
      {confirmAll && (
        <div className="notice confirm">
          <span>{t('incomplete.downloadAllConfirm', { tracks: fmtNumber(missingTracks), count: list.length })}</span>
          <div className="row">
            <button className="btn btn-primary btn-sm" onClick={() => void queueAll()}>{t('incomplete.downloadAllStart')}</button>
            <button className="btn btn-ghost btn-sm" onClick={() => setConfirmAll(false)}>{t('common.cancel')}</button>
          </div>
        </div>
      )}
      <div className="tab-summary muted">
        {t('incomplete.releaseCount', { count: list.length })} · {t('incomplete.missingCount', { count: missingTracks, formatted: fmtNumber(missingTracks) })}
      </div>
      {!Object.keys(snap.tracks).length ? (
        <Empty>{t('library.empty')}</Empty>
      ) : !all.length ? (
        <Empty>{t('incomplete.allComplete')}</Empty>
      ) : !list.length ? (
        <Empty>{showHidden ? t('incomplete.noneHidden') : t('incomplete.noMatch')}</Empty>
      ) : (
        <>
          <div className="inc-list">
            {list.slice(0, limit).map((r) => <IncompleteRow key={r.releaseId} r={r} hidden={showHidden} />)}
          </div>
          {list.length > limit && (
            <div className="load-more">
              <button className="btn btn-ghost" onClick={() => setLimit((n) => n + PAGE)}>{t('common.loadMore')}</button>
            </div>
          )}
        </>
      )}
    </>
  )
}

const IncompleteRow = memo(function IncompleteRow({ r, hidden }: { r: IncompleteRelease; hidden: boolean }) {
  const { t } = useTranslation()
  const queued = useDownloads((s) => openJobsByRelease(s.queue).get(r.releaseId) ?? 0)
  const toggle = useHiddenIncomplete((s) => s.toggle)
  const missing = r.total - r.done
  const meta = [r.type && t(`releaseType.${r.type}`, { defaultValue: r.type }), r.year, r.catalogId].filter(Boolean).join(' · ')
  return (
    <div className="inc-row">
      <Link to={`/release/${r.releaseId}`}><Cover src={releaseCover(r.releaseId, 120, r.coverFileId)} alt={r.title} size={56} /></Link>
      <div className="inc-main">
        <div className="inc-title">
          <Link to={`/release/${r.releaseId}`} className="strong">{r.title || t('incomplete.unknownRelease')}</Link>
          {r.artist && <span className="muted"> – <ArtistLinks text={r.artist} releaseId={r.releaseId} /></span>}
        </div>
        <div className="inc-sub muted">
          {meta && <span>{meta}</span>}
          <span className="fmt">{FORMAT_LABEL[r.format]}</span>
          {r.lastAt > 0 && <span>{t('incomplete.lastDownloaded', { date: fmtDay(new Date(r.lastAt).toISOString()) })}</span>}
        </div>
        <div className="inc-progress">
          <div className="bar"><div className="bar-fill" style={{ width: `${(r.done / r.total) * 100}%` }} /></div>
          <span className="inc-count">{r.done}/{r.total}</span>
          <span className="muted">{t('incomplete.missingTracks', { count: missing })}</span>
        </div>
      </div>
      <div className="inc-actions">
        {queued > 0 ? (
          <Link to="/downloads" className="inc-queued">{t('incomplete.inQueue', { count: queued })}</Link>
        ) : (
          <button className="btn btn-secondary btn-sm" onClick={() => void downloadRelease(r.releaseId, r.format)}>
            <IconDownload size={14} /> {t('library.downloadMissing')}
          </button>
        )}
        {hidden ? (
          <button className="btn btn-ghost btn-sm" onClick={() => toggle(r.releaseId)}>{t('incomplete.unhide')}</button>
        ) : (
          <button className="icon-btn" title={t('incomplete.hideHint')} aria-label={t('incomplete.hide')} onClick={() => toggle(r.releaseId)}>
            <IconX size={16} />
          </button>
        )}
      </div>
    </div>
  )
})

/** Bibliotheks-Werkzeuge (Prüfen, Scannen, Tags & Ordner) und Hinweis auf verschwundene Dateien. */
function LibraryTools() {
  const { t } = useTranslation()
  const snap = useLibrary((s) => s.snap)
  const root = useSettings((s) => s.settings?.downloadRoot)
  const template = useSettings((s) => s.settings?.pathTemplate)
  const [busy, setBusy] = useState(false)
  const [confirmRefresh, setConfirmRefresh] = useState(false)
  const [progress, setProgress] = useState<LibraryRefreshProgress | null>(null)
  const [showMissing, setShowMissing] = useState(false)
  useEffect(() => window.ss.library.onRefreshProgress(setProgress), [])

  const stats = useMemo(() => {
    const tracks = Object.values(snap.tracks)
    let size = 0
    for (const tr of tracks) for (const f of tr.files) if (!f.missing) size += f.size
    const missing = tracks
      .filter((tr) => tr.files.length > 0 && tr.files.every((f) => f.missing))
      .sort((a, b) => `${a.artist} ${a.title}`.localeCompare(`${b.artist} ${b.title}`, locale()))
    return { count: tracks.length, size, missing }
  }, [snap])

  const run = async (fn: () => Promise<{ scanned: number; added: number; missing: number }>): Promise<void> => {
    setBusy(true)
    try {
      const r = await fn()
      toast('success', t('library.scanResult', { scanned: r.scanned, added: r.added, missing: r.missing }))
    } catch (e) {
      toast('error', String(e))
    } finally {
      setBusy(false)
    }
  }

  const refresh = async (): Promise<void> => {
    setConfirmRefresh(false)
    setBusy(true)
    try {
      const r = await window.ss.library.refresh()
      toast('success', t('library.refreshResult', { retagged: r.retagged, moved: r.moved }))
      if (r.failed) toast('error', t('library.refreshFailed', { count: r.failed, error: r.errors[0]?.error ?? '' }))
    } catch (e) {
      toast('error', e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(e))
    } finally {
      setBusy(false)
      setProgress(null)
    }
  }

  return (
    <>
      <div className="lib-tools">
        <span className="muted">
          {t('incomplete.library')}: {t('common.trackCount', { count: stats.count, formatted: fmtNumber(stats.count) })} · {t('common.releaseCount', { count: Object.keys(snap.releases).length })} · {fmtBytes(stats.size)}
        </span>
        <div className="row">
          <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void run(() => window.ss.library.verify())}>
            <IconRefresh size={14} /> {t('library.verify')}
          </button>
          <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void run(() => window.ss.library.scan())} title={t('library.scanHint')}>
            <IconFolder size={14} /> {t('library.scan')}
          </button>
          <button className="btn btn-ghost btn-sm" disabled={busy || !stats.count} onClick={() => setConfirmRefresh(true)} title={t('library.refreshHint')}>
            <IconRefresh size={14} /> {progress ? t('library.refreshProgress', { done: progress.done, total: progress.total }) : t('library.refresh')}
          </button>
          {root && <button className="btn btn-ghost btn-sm" onClick={() => void window.ss.shell.openPath(root)}>{t('library.openFolder')}</button>}
        </div>
      </div>
      {confirmRefresh && (
        <div className="notice confirm">
          <span>{t('library.refreshConfirm', { count: stats.count, template })}</span>
          <div className="row">
            <button className="btn btn-primary btn-sm" onClick={() => void refresh()}>{t('library.refreshStart')}</button>
            <button className="btn btn-ghost btn-sm" onClick={() => setConfirmRefresh(false)}>{t('common.cancel')}</button>
          </div>
        </div>
      )}
      {stats.missing.length > 0 && (
        <div className="notice warn missing-notice">
          <div className="missing-head">
            <IconAlert size={16} /> <span>{t('library.missingNotice', { count: stats.missing.length })}</span>
            <div className="row">
              <button className="btn btn-ghost btn-sm" onClick={() => setShowMissing((v) => !v)}>
                {showMissing ? t('library.hideMissing') : t('library.showMissing')}
              </button>
              <button className="btn btn-secondary btn-sm" onClick={() => void redownloadMissing(stats.missing)}>{t('library.redownloadAll')}</button>
            </div>
          </div>
          {showMissing && (
            <div className="missing-list">
              {stats.missing.map((tr) => {
                const file = tr.files[0]
                return (
                  <div key={tr.trackId} className="missing-item">
                    <span className="t">
                      <TrackLink trackId={tr.trackId} title={tr.title} />
                      <span className="muted"> · <ArtistLinks artists={tr.artists} text={tr.artist} trackId={tr.trackId} /></span>
                    </span>
                    <span className="muted path" title={file?.path}>{file?.path}</span>
                    <button className="btn btn-ghost btn-sm" onClick={() => void redownloadMissing([tr])}>{t('download.redownload')}</button>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}
    </>
  )
}
