import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { t } from '../i18n'
import type { DownloadFormat, DownloadJob, EnqueueTrack, JobStatus, QueueProgress, QueueState } from '@shared/types'
import { backgroundSaver, debounced, readJson } from '../jsonFile'
import type { WorkerContext, WorkerResult } from './downloader'

/**
 * Wo ein angehaltener Download weitermachen kann: signierter Link (solange gültig), angefangene Datei
 * und Merkmale der Datei, um beim Fortsetzen sicherzugehen, dass die Bytes zusammenpassen.
 * Bleibt im Hauptprozess (queue.json) – die Oberfläche bekommt den signierten Link nicht zu sehen.
 */
export interface ResumeInfo {
  url?: string
  /** ms seit 1970 */
  expires?: number
  partial: string
  etag?: string
  total?: number
}

export interface QueueJob extends DownloadJob {
  resume?: ResumeInfo
}

export type Worker = (job: QueueJob, ctx: WorkerContext) => Promise<WorkerResult>

/** Fehlercodes, bei denen die ganze Warteschlange angehalten wird (Abo/Kontingent). */
export const QUOTA_CODES = new Set(['download.monthly_limit', 'download.trial_allowance_used', 'gold.download.requires_subscription'])
export const MAX_ATTEMPTS = 3

interface ErrorLike {
  status?: number
  code?: string
  message?: string
  name?: string
}

export function classifyError(e: unknown): 'quota' | 'auth' | 'transient' | 'fatal' | 'aborted' {
  const err = (e ?? {}) as ErrorLike
  if (err.name === 'AbortError') return 'aborted'
  if (err.code && QUOTA_CODES.has(err.code)) return 'quota'
  if (err.code === 'transfer.incomplete') return 'transient'
  if (err.status === 401) return 'auth'
  if (err.code === 'download.http' && err.status === 403) return 'transient' // signierte URL abgelaufen
  if (err.status === 429 || (err.status !== undefined && err.status >= 500)) return 'transient'
  if (err.status === undefined || err.status === 0) {
    // Netzwerkfehler (kein HTTP-Status) – außer es ist ein Logikfehler aus dem Code
    return /net::|fetch failed|ECONN|ETIMEDOUT|ENOTFOUND|socket|network/i.test(err.message ?? '')
      ? 'transient'
      : 'fatal'
  }
  return 'fatal'
}

export interface QueueOptions {
  stateFile: string
  worker: Worker
  concurrency: () => number
  retryDelayMs?: number
}

const ACTIVE: JobStatus[] = ['preparing', 'downloading', 'tagging']

/** Download-Warteschlange mit Parallelität, Wiederholungen und Stopp bei Kontingent-Fehlern. */
export class DownloadQueue {
  private jobs: QueueJob[] = []
  private paused = false
  private pauseReason: string | undefined
  private retryAt: number | undefined
  private controllers = new Map<string, AbortController>()
  /** Jobs, die gerade wegen „Pausieren“ abgebrochen werden – sie gehen zurück in die Warteschlange. */
  private stopping = new Set<string>()
  private listeners = new Set<(s: QueueState) => void>()
  private progressListeners = new Set<(p: QueueProgress) => void>()
  private retryTimer: NodeJS.Timeout | null = null
  private readonly saver: ReturnType<typeof backgroundSaver>
  private notifier = debounced(() => this.emit(), 150)
  private progressNotifier = debounced(() => this.emitProgress(), 250)
  private readonly retryDelay: number

  constructor(private readonly opts: QueueOptions) {
    this.retryDelay = opts.retryDelayMs ?? 60_000
    this.saver = backgroundSaver(opts.stateFile, () => this.persisted(), 1000)
    const saved = readJson<{ jobs?: QueueJob[]; paused?: boolean }>(opts.stateFile, {})
    this.jobs = (saved.jobs ?? []).map((j) => (ACTIVE.includes(j.status) ? { ...j, status: 'queued', loaded: 0 } : j))
    // Nach Neustart offene Jobs nicht automatisch starten (Kontingent!) – Nutzer setzt fort.
    if (this.jobs.some((j) => j.status === 'queued')) {
      this.paused = true
      this.pauseReason = t('queue.restoredPaused')
    }
  }

  state(): QueueState {
    const jobs = this.jobs.map(({ resume: _resume, ...j }): DownloadJob => j)
    return { jobs, paused: this.paused, pauseReason: this.pauseReason, retryAt: this.retryAt }
  }

  onChange(cb: (s: QueueState) => void): () => void {
    this.listeners.add(cb)
    return () => this.listeners.delete(cb)
  }

  /** Nur der Fortschritt laufender Downloads – häufig, aber klein (statt jedes Mal die ganze Warteschlange). */
  onProgress(cb: (p: QueueProgress) => void): () => void {
    this.progressListeners.add(cb)
    return () => this.progressListeners.delete(cb)
  }

  private emit(): void {
    const s = this.state()
    for (const l of this.listeners) l(s)
  }

  private emitProgress(): void {
    const p: QueueProgress = {}
    for (const j of this.jobs) if (j.status === 'downloading') p[j.id] = { loaded: j.loaded, total: j.total }
    for (const l of this.progressListeners) l(p)
  }

  private persisted(): { jobs: QueueJob[]; paused: boolean } {
    const keep = this.jobs.filter((j) => j.status !== 'done' && j.status !== 'copied' && j.status !== 'skipped' && j.status !== 'cancelled')
    return { jobs: keep, paused: this.paused }
  }

  private changed(): void {
    this.saver.schedule()
    this.notifier.schedule()
  }

  flush(): void {
    this.saver.flush()
  }

  private update(id: string, patch: Partial<QueueJob>): void {
    const j = this.jobs.find((x) => x.id === id)
    if (j) Object.assign(j, patch)
    this.changed()
  }

  /**
   * Fortschritt nur anzeigen, nicht speichern: kommt alle 200 ms und wird nach einem Neustart
   * ohnehin auf 0 gesetzt – sonst würde queue.json während Downloads jede Sekunde neu geschrieben.
   */
  private updateProgress(id: string, loaded: number, total: number): void {
    const j = this.jobs.find((x) => x.id === id)
    if (!j) return
    j.loaded = loaded
    j.total = total
    this.progressNotifier.schedule()
  }

  enqueue(tracks: EnqueueTrack[], format: DownloadFormat, force = false): number {
    let added = 0
    for (const t of tracks) {
      // Derselbe Track darf für mehrere Releases (Single + Album) in der Warteschlange stehen
      const same = (j: QueueJob): boolean => j.trackId === t.trackId && j.format === format && j.releaseId === t.releaseId
      const dup = this.jobs.find((j) => same(j) && (j.status === 'queued' || ACTIVE.includes(j.status)))
      if (dup) continue
      // Frühere, abgeschlossene/fehlerhafte Einträge desselben Tracks ersetzen
      this.jobs = this.jobs.filter((j) => !same(j))
      this.jobs.push({
        id: randomUUID(),
        trackId: t.trackId,
        releaseId: t.releaseId,
        title: t.title,
        artist: t.artist,
        releaseTitle: t.releaseTitle,
        format,
        force,
        status: 'queued',
        loaded: 0,
        total: 0,
        attempts: 0,
        addedAt: Date.now()
      })
      added++
    }
    this.changed()
    this.pump()
    return added
  }

  /**
   * Hält die Warteschlange an. Mit `stopRunning` (Pausieren-Knopf) werden auch laufende Downloads sofort
   * angehalten: die angefangene Datei bleibt liegen und wird beim Fortsetzen weitergeladen.
   * Bei Kontingent-/Anmeldefehlern laufen begonnene Downloads dagegen zu Ende – ihr Link ist schon geholt.
   */
  pause(reason?: string, stopRunning = false): void {
    this.paused = true
    this.pauseReason = reason
    if (stopRunning) {
      for (const j of this.jobs) {
        if (j.status !== 'preparing' && j.status !== 'downloading') continue
        this.stopping.add(j.id)
        this.controllers.get(j.id)?.abort()
      }
    }
    this.changed()
  }

  resume(): void {
    this.paused = false
    this.pauseReason = undefined
    this.retryAt = undefined
    this.changed()
    this.pump()
  }

  cancel(id: string): void {
    const j = this.jobs.find((x) => x.id === id)
    if (!j) return
    const running = this.controllers.get(id)
    running?.abort()
    if (j.status === 'queued' || ACTIVE.includes(j.status)) this.update(id, { status: 'cancelled', finishedAt: Date.now() })
    // Läuft der Job noch, räumt run() auf, sobald der Download wirklich beendet ist
    if (!running) this.discardPartial(j)
  }

  /** Angefangene Datei eines angehaltenen Downloads löschen (abgebrochen). */
  private discardPartial(j: QueueJob): void {
    const partial = j.resume?.partial
    if (!partial) return
    j.resume = undefined
    void rm(partial, { force: true }).catch(() => undefined)
    this.changed()
  }

  retry(id?: string): void {
    for (const j of this.jobs) {
      if ((id ? j.id === id : true) && (j.status === 'error' || j.status === 'cancelled')) {
        Object.assign(j, { status: 'queued', attempts: 0, error: undefined, errorCode: undefined, loaded: 0 })
      }
    }
    this.changed()
    this.pump()
  }

  clearFinished(): void {
    this.jobs = this.jobs.filter((j) => j.status === 'queued' || ACTIVE.includes(j.status) || j.status === 'error')
    this.changed()
  }

  /** Laufen gerade Downloads (oder Vorbereitung/Tagging)? */
  isBusy(): boolean {
    return this.activeCount() > 0
  }

  private activeCount(): number {
    return this.jobs.filter((j) => ACTIVE.includes(j.status)).length
  }

  pump(): void {
    if (this.paused) return
    if (this.retryAt && Date.now() < this.retryAt) return
    this.retryAt = undefined
    while (this.activeCount() < this.opts.concurrency()) {
      // Nie denselben Track parallel laden: der zweite Job (anderes Release) wartet und kann danach kopiert werden
      const busy = new Set(this.jobs.filter((j) => ACTIVE.includes(j.status)).map((j) => `${j.trackId}|${j.format}`))
      const next = this.jobs.find((j) => j.status === 'queued' && !busy.has(`${j.trackId}|${j.format}`))
      if (!next) break
      void this.run(next)
    }
  }

  private scheduleRetry(): void {
    this.retryAt = Date.now() + this.retryDelay
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      this.retryAt = undefined
      this.changed()
      this.pump()
    }, this.retryDelay)
  }

  private async run(job: QueueJob): Promise<void> {
    const ctrl = new AbortController()
    this.controllers.set(job.id, ctrl)
    this.stopping.delete(job.id)
    this.update(job.id, { status: 'preparing', attempts: job.attempts + 1, error: undefined, errorCode: undefined })
    try {
      const result = await this.opts.worker(job, {
        signal: ctrl.signal,
        setStatus: (status) => this.update(job.id, { status }),
        progress: (loaded, total) => this.updateProgress(job.id, loaded, total),
        setResume: (resume) => this.update(job.id, { resume }),
        pausing: () => this.stopping.has(job.id) && job.status !== 'cancelled'
      })
      this.update(job.id, { status: result.status, path: result.path, finishedAt: Date.now(), resume: undefined })
    } catch (e) {
      const kind = classifyError(e)
      const err = e as ErrorLike
      const message = err.message ?? String(e)
      if (job.status === 'cancelled') {
        this.update(job.id, { finishedAt: Date.now() })
        this.discardPartial(job)
      } else if (this.stopping.has(job.id)) {
        // Pausiert: zurück in die Warteschlange, zählt nicht als Versuch; Fortschritt bleibt sichtbar
        this.update(job.id, { status: 'queued', attempts: Math.max(0, job.attempts - 1), error: undefined, errorCode: undefined })
      } else if (kind === 'aborted') {
        this.update(job.id, { status: 'cancelled', finishedAt: Date.now() })
        this.discardPartial(job)
      } else if (kind === 'quota') {
        // Job bleibt in der Warteschlange, Queue stoppt – SoundScout-Limit wird respektiert.
        this.update(job.id, { status: 'queued', attempts: 0, loaded: 0, error: message, errorCode: err.code })
        this.pause(message)
      } else if (kind === 'auth') {
        this.update(job.id, { status: 'queued', attempts: 0, loaded: 0, error: message, errorCode: err.code })
        this.pause(t('queue.signInRequired'))
      } else if (kind === 'transient' && job.attempts < MAX_ATTEMPTS) {
        this.update(job.id, { status: 'queued', loaded: 0, error: t('queue.retryIn', { message, seconds: Math.round(this.retryDelay / 1000) }), errorCode: err.code })
        this.scheduleRetry()
      } else {
        this.update(job.id, { status: 'error', error: message, errorCode: err.code, finishedAt: Date.now() })
      }
    } finally {
      this.controllers.delete(job.id)
      this.stopping.delete(job.id)
      this.pump()
    }
  }
}
