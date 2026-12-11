import { rmSync } from 'node:fs'
import { TRAFFIC_KINDS, type TrafficDay, type TrafficKind } from '@shared/types'
import { debounced, readJson, writeJsonAtomic } from '../jsonFile'

const dayKey = (ts: number): string => {
  const d = new Date(ts)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

const emptyDay = (day: string): TrafficDay => ({ day, stream: 0, download: 0, cover: 0, api: 0 })

/**
 * Zählt die tatsächlich übers Netz empfangenen Bytes (Stream, Downloads, Cover, API) pro Tag.
 * Gespeichert wird gebündelt alle 30 s und beim Beenden.
 */
export class TrafficMeter {
  private days: Map<string, TrafficDay>
  private readonly save = debounced(() => writeJsonAtomic(this.file, { days: [...this.days.values()] }), 30_000)

  constructor(
    private readonly file: string,
    private readonly enabled: () => boolean = () => true,
    private readonly now: () => number = Date.now
  ) {
    const stored = readJson<{ days?: Partial<TrafficDay>[] }>(file, {}).days ?? []
    this.days = new Map()
    for (const raw of stored) {
      if (typeof raw?.day !== 'string') continue
      const d = emptyDay(raw.day)
      for (const k of TRAFFIC_KINDS) d[k] = typeof raw[k] === 'number' && raw[k] > 0 ? raw[k] : 0
      this.days.set(d.day, d)
    }
  }

  add(kind: TrafficKind, bytes: number): void {
    if (!(bytes > 0) || !this.enabled()) return
    const key = dayKey(this.now())
    const d = this.days.get(key) ?? emptyDay(key)
    d[kind] += bytes
    this.days.set(key, d)
    this.save.schedule()
  }

  list(): TrafficDay[] {
    return [...this.days.values()].map((d) => ({ ...d }))
  }

  flush(): void {
    if (this.days.size) this.save.flush()
  }

  clear(): void {
    this.days.clear()
    this.save.flush()
    rmSync(this.file, { force: true })
  }
}

/**
 * Reicht eine Antwort durch und meldet die empfangenen Bytes, während der Body gelesen wird –
 * abgebrochene Übertragungen zählen also nur, soweit sie wirklich geladen wurden.
 * Komprimierte Antworten (gzip …) werden entpackt geliefert; dann zählt die Content-Length (= Bytes auf der Leitung).
 */
export function meterResponse(res: Response, onBytes: (n: number) => void): Response {
  if (!res.body || [101, 204, 205, 304].includes(res.status)) return res
  const encoding = res.headers.get('content-encoding')?.trim().toLowerCase()
  const wireLength = Number(res.headers.get('content-length'))
  if (encoding && encoding !== 'identity' && wireLength > 0) {
    onBytes(wireLength)
    return res
  }
  const counter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, ctrl) {
      onBytes(chunk.byteLength)
      ctrl.enqueue(chunk)
    }
  })
  return new Response(res.body.pipeThrough(counter), { status: res.status, statusText: res.statusText, headers: res.headers })
}
