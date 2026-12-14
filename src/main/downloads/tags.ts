import type { Worker } from 'node:worker_threads'
import type { TrackMeta } from './meta'
import { readEmbeddedPicture, readSoundScoutIds, writeTags, type CoverImage, type SoundScoutIds } from './tagger'

/**
 * Tags lesen/schreiben, ohne den Hauptprozess zu blockieren.
 *
 * node-taglib-sharp arbeitet synchron und schreibt beim Speichern oft die ganze Datei neu (30–60 MB FLAC).
 * Im Hauptprozess hängen währenddessen API-Aufrufe, Cover und lokale Wiedergabe – deshalb läuft das in einem
 * Worker-Thread. Ohne Worker (Tests, oder wenn er nicht startet) wird direkt im Prozess getaggt.
 */
export type TagRequest =
  | { op: 'write'; path: string; meta: TrackMeta; cover: CoverImage | null; replaceCover: boolean }
  | { op: 'picture'; path: string }
  | { op: 'ids'; path: string }

export function runTagRequest(req: TagRequest): unknown {
  switch (req.op) {
    case 'write':
      // Über die Thread-Grenze kommt ein Uint8Array statt eines Buffers an
      return writeTags(req.path, req.meta, req.cover && { ...req.cover, data: toBuffer(req.cover.data) }, req.replaceCover)
    case 'picture':
      return readEmbeddedPicture(req.path)
    case 'ids':
      return readSoundScoutIds(req.path)
  }
}

const toBuffer = (d: Uint8Array): Buffer => (Buffer.isBuffer(d) ? d : Buffer.from(d.buffer, d.byteOffset, d.byteLength))

interface Pending {
  req: TagRequest
  resolve(v: unknown): void
  reject(e: unknown): void
}

export interface WorkerReply {
  id: number
  result?: unknown
  error?: { message: string; name?: string; code?: string }
}

const IDLE_MS = 60_000

/** Ein Worker-Thread, der Aufträge der Reihe nach abarbeitet und sich nach einer Minute Leerlauf beendet. */
class TagWorker {
  private worker: Worker | null = null
  private pending = new Map<number, Pending>()
  private seq = 0
  private idle: NodeJS.Timeout | null = null
  /** Startet der Worker nicht (z.B. Datei fehlt im Paket), wird dauerhaft im Prozess getaggt. */
  private broken = false
  private everReplied = false

  constructor(private readonly spawn: () => Worker) {}

  call(req: TagRequest): Promise<unknown> {
    if (this.broken) return inProcess(req)
    const w = this.ensure()
    if (!w) return inProcess(req)
    if (this.idle) clearTimeout(this.idle)
    this.idle = null
    const id = ++this.seq
    return new Promise((resolve, reject) => {
      this.pending.set(id, { req, resolve, reject })
      w.postMessage({ id, req })
    })
  }

  private ensure(): Worker | null {
    if (this.worker) return this.worker
    try {
      const w = this.spawn()
      w.unref()
      w.on('message', (msg: WorkerReply) => this.reply(msg))
      w.on('error', (e) => this.fail(w, e))
      w.on('exit', (code) => this.fail(w, new Error(`Tag worker exited (${code})`)))
      this.worker = w
      return w
    } catch (e) {
      console.warn('[tags] worker unavailable, tagging in-process:', e)
      this.broken = true
      return null
    }
  }

  private reply(msg: WorkerReply): void {
    this.everReplied = true
    const p = this.pending.get(msg.id)
    if (!p) return
    this.pending.delete(msg.id)
    if (msg.error) p.reject(Object.assign(new Error(msg.error.message), { name: msg.error.name, code: msg.error.code }))
    else p.resolve(msg.result)
    if (!this.pending.size) this.scheduleIdle()
  }

  private scheduleIdle(): void {
    if (this.idle) clearTimeout(this.idle)
    this.idle = setTimeout(() => {
      this.idle = null
      if (this.pending.size || !this.worker) return
      const w = this.worker
      this.worker = null
      void w.terminate()
    }, IDLE_MS)
    this.idle.unref?.()
  }

  /** Worker abgestürzt oder beendet: offene Aufträge im Prozess erledigen, beim nächsten Mal neu starten. */
  private fail(w: Worker, e: unknown): void {
    if (this.worker !== w) return
    this.worker = null
    if (!this.everReplied) {
      console.warn('[tags] worker failed to start, tagging in-process:', e)
      this.broken = true
    }
    const open = [...this.pending.values()]
    this.pending.clear()
    for (const p of open) inProcess(p.req).then(p.resolve, p.reject)
  }
}

const inProcess = async (req: TagRequest): Promise<unknown> => runTagRequest(req)

let backend: (req: TagRequest) => Promise<unknown> = inProcess

/** Ab jetzt in einem Worker-Thread taggen (wird beim App-Start gesetzt). */
export function startTagWorker(spawn: () => Worker): void {
  const w = new TagWorker(spawn)
  backend = (req) => w.call(req)
}

export const tags = {
  write: async (path: string, meta: TrackMeta, cover?: CoverImage | null, replaceCover = false): Promise<void> => {
    await backend({ op: 'write', path, meta, cover: cover ?? null, replaceCover })
  },
  picture: async (path: string): Promise<CoverImage | null> => {
    const r = (await backend({ op: 'picture', path })) as CoverImage | null
    return r && { data: toBuffer(r.data), mimeType: r.mimeType }
  },
  ids: (path: string): Promise<SoundScoutIds | null> => backend({ op: 'ids', path }) as Promise<SoundScoutIds | null>
}
