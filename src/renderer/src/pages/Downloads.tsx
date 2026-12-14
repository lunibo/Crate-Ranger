import { memo, useMemo, useState } from 'react'
import { Link, NavLink } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import type { DownloadJob, JobStatus } from '@shared/types'
import { FORMAT_LABEL } from '@shared/types'
import { releaseCover } from '../lib/api'
import { fmtBytes, fmtTime } from '../lib/format'
import { incompleteReleases, openJobCount, useDownloads, useHiddenIncomplete, useLibrary } from '../lib/stores'
import { IncompleteView } from './Incomplete'
import { Cover, Empty } from '../components/Common'
import { QuotaMeter } from '../components/QuotaMeter'
import { ArtistLinks, TrackLink } from '../components/ArtistLinks'
import { IconAlert, IconCheck, IconFolder, IconRefresh, IconX } from '../components/Icons'

/** Neu zeichnen nur, wenn sich am Job etwas Sichtbares ändert (die Warteschlange kommt bei jeder Änderung komplett neu). */
const sameJob = (a: { j: DownloadJob }, b: { j: DownloadJob }): boolean =>
  a.j.id === b.j.id && a.j.status === b.j.status && a.j.error === b.j.error && a.j.path === b.j.path &&
  a.j.loaded === b.j.loaded && a.j.total === b.j.total && a.j.title === b.j.title

const JobRow = memo(function JobRow({ j: job }: { j: DownloadJob }) {
  const { t } = useTranslation()
  // Laufender Fortschritt kommt über einen eigenen Kanal – nur diese Zeile zeichnet dann neu
  const live = useDownloads((s) => s.progress[job.id])
  const j = live && job.status === 'downloading' ? { ...job, ...live } : job
  const pct = j.total ? Math.round((j.loaded / j.total) * 100) : 0
  const active = j.status === 'downloading' || j.status === 'preparing' || j.status === 'tagging'
  // Angehalten mittendrin: wartet wieder, geht beim Fortsetzen an dieser Stelle weiter
  const paused = j.status === 'queued' && j.total > 0 && j.loaded > 0
  return (
    <div className={`job job-${j.status}`}>
      <Link to={`/release/${j.releaseId}`}><Cover src={releaseCover(j.releaseId, 96)} alt={j.title} size={44} /></Link>
      <div className="job-main">
        <div className="job-title">
          <TrackLink trackId={j.trackId} title={j.title} />
          <span className="muted"> – <ArtistLinks text={j.artist} trackId={j.trackId} releaseId={j.releaseId} /></span>
          {j.releaseTitle && <span className="muted"> · <Link to={`/release/${j.releaseId}`}>{j.releaseTitle}</Link></span>}
        </div>
        <div className="job-sub">
          <span className="fmt">{FORMAT_LABEL[j.format]}</span>
          <span className={`job-status s-${paused ? 'paused' : j.status}`}>{paused ? t('jobStatus.paused') : t(`jobStatus.${j.status}`)}</span>
          {(j.status === 'downloading' || paused) && j.total > 0 && <span className="muted">{fmtBytes(j.loaded)} / {fmtBytes(j.total)}</span>}
          {j.error && <span className="job-error" title={j.error}>{j.error}</span>}
        </div>
        {(active || paused) && <div className={`bar ${paused ? 'paused' : ''}`}><div className="bar-fill" style={{ width: `${j.status === 'tagging' ? 100 : pct}%` }} /></div>}
      </div>
      <div className="job-actions">
        {(j.status === 'done' || j.status === 'copied' || j.status === 'skipped') && j.path && (
          <button className="icon-btn" title={t('common.showInExplorer')} onClick={() => void window.ss.shell.showItem(j.path!)}><IconFolder size={16} /></button>
        )}
        {(j.status === 'done' || j.status === 'copied') && <span className="status ok"><IconCheck size={16} /></span>}
        {(j.status === 'error' || j.status === 'cancelled') && (
          <button className="icon-btn" title={t('common.retry')} onClick={() => void window.ss.downloads.retry(j.id)}><IconRefresh size={16} /></button>
        )}
        {(j.status === 'queued' || active) && (
          <button className="icon-btn" title={t('common.cancel')} onClick={() => void window.ss.downloads.cancel(j.id)}><IconX size={16} /></button>
        )}
      </div>
    </div>
  )
}, sameJob)

const ACTIVE_STATUSES: JobStatus[] = ['queued', 'preparing', 'downloading', 'tagging']
const ORDER: JobStatus[] = ['downloading', 'tagging', 'preparing', 'queued', 'error', 'cancelled', 'done', 'copied', 'skipped']
/** Lange Warteschlangen (z.B. ganze Playlists) nicht auf einmal rendern */
const PAGE = 100

/** Downloads-Ansicht mit den Tabs „Warteschlange“ und „Unvollständig“. */
export function DownloadsPage({ tab }: { tab: 'queue' | 'incomplete' }) {
  const { t } = useTranslation()
  const open = useDownloads((s) => openJobCount(s.queue))
  const hidden = useHiddenIncomplete((s) => s.ids)
  const incomplete = useLibrary((s) => incompleteReleases(s.snap).filter((r) => !hidden.has(r.releaseId)).length)
  const tabClass = ({ isActive }: { isActive: boolean }): string => `tab ${isActive ? 'active' : ''}`
  return (
    <div className="page">
      <h1 className="page-title">{t('nav.downloads')}</h1>
      <nav className="tabbar" aria-label={t('nav.downloads')}>
        <NavLink to="/downloads" end className={tabClass}>
          {t('downloads.tabQueue')}{open ? <span className="tab-count">{open}</span> : null}
        </NavLink>
        <NavLink to="/downloads/incomplete" className={tabClass}>
          {t('incomplete.tab')}{incomplete ? <span className="tab-count">{incomplete}</span> : null}
        </NavLink>
      </nav>
      {tab === 'queue' ? <QueueView /> : <IncompleteView />}
    </div>
  )
}

function QueueView() {
  const { t } = useTranslation()
  const q = useDownloads((s) => s.queue)
  const counts = q.jobs.reduce<Record<string, number>>((m, j) => ({ ...m, [j.status]: (m[j.status] ?? 0) + 1 }), {})
  const open = ACTIVE_STATUSES.reduce((n, s) => n + (counts[s] ?? 0), 0)
  const [limit, setLimit] = useState(PAGE)
  const jobs = useMemo(
    () => [...q.jobs].sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status) || a.addedAt - b.addedAt),
    [q.jobs]
  )
  return (
    <>
      <div className="tab-summary muted">{t('downloads.summary', { open, done: counts.done ?? 0, copied: counts.copied ?? 0, skipped: counts.skipped ?? 0, errors: counts.error ?? 0 })}</div>
      <QuotaMeter />
      {q.paused && (
        <div className="notice warn">
          <IconAlert size={16} /> <span>{q.pauseReason ? t('downloads.pausedReason', { reason: q.pauseReason }) : t('downloads.paused')}</span>
          <button className="btn btn-primary btn-sm" onClick={() => void window.ss.downloads.resume()}>{t('downloads.resume')}</button>
        </div>
      )}
      {q.retryAt && !q.paused && (
        <div className="notice">{t('downloads.retryAt', { time: fmtTime(q.retryAt) })}</div>
      )}
      <div className="actions">
        {!q.paused ? (
          <button className="btn btn-secondary" onClick={() => void window.ss.downloads.pause()} disabled={!open}>{t('downloads.pause')}</button>
        ) : (
          <button className="btn btn-secondary" onClick={() => void window.ss.downloads.resume()}>{t('downloads.resume')}</button>
        )}
        <button className="btn btn-secondary" onClick={() => void window.ss.downloads.retry()} disabled={!counts.error && !counts.cancelled}>{t('downloads.retryFailed')}</button>
        <button className="btn btn-ghost" onClick={() => void window.ss.downloads.clearFinished()}>{t('downloads.clearFinished')}</button>
      </div>
      {jobs.length ? (
        <>
          <div className="jobs">{jobs.slice(0, limit).map((j) => <JobRow key={j.id} j={j} />)}</div>
          {jobs.length > limit && (
            <div className="load-more">
              <button className="btn btn-ghost" onClick={() => setLimit((n) => n + PAGE)}>
                {t('downloads.showMore', { count: Math.min(PAGE, jobs.length - limit), rest: jobs.length - limit })}
              </button>
            </div>
          )}
        </>
      ) : (
        <Empty>{t('downloads.empty')}</Empty>
      )}
    </>
  )
}
