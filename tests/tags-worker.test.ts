import { EventEmitter } from 'node:events'
import type { Worker } from 'node:worker_threads'
import { describe, expect, it, vi } from 'vitest'

// Echte Tag-Funktionen ersetzen: hier geht es nur um die Weiterleitung an den Worker bzw. den Rückfall
vi.mock('../src/main/downloads/tagger', () => ({
  writeTags: vi.fn(),
  readEmbeddedPicture: vi.fn(() => ({ data: Buffer.from([1, 2, 3]), mimeType: 'image/png' })),
  readSoundScoutIds: vi.fn((path: string) => ({ trackId: `local:${path}` }))
}))

/** Minimaler Ersatz für einen Worker-Thread: antwortet per `respond`, wie der echte tagWorker. */
class FakeWorker extends EventEmitter {
  posted: { id: number; req: { op: string; path: string } }[] = []
  terminated = false
  postMessage(msg: { id: number; req: { op: string; path: string } }): void {
    this.posted.push(msg)
  }
  unref(): void {}
  async terminate(): Promise<number> {
    this.terminated = true
    return 0
  }
  respond(i: number, result: unknown): void {
    this.emit('message', { id: this.posted[i].id, result })
  }
}

async function load() {
  vi.resetModules()
  return await import('../src/main/downloads/tags')
}

describe('Tags im Worker-Thread', () => {
  it('ohne Worker wird direkt im Prozess getaggt', async () => {
    const { tags } = await load()
    expect(await tags.ids('/a.flac')).toEqual({ trackId: 'local:/a.flac' })
  })

  it('leitet Aufträge an den Worker weiter und liefert dessen Antworten', async () => {
    const { tags, startTagWorker } = await load()
    const w = new FakeWorker()
    startTagWorker(() => w as unknown as Worker)
    const ids = tags.ids('/b.flac')
    const pic = tags.picture('/b.flac')
    expect(w.posted.map((m) => m.req.op)).toEqual(['ids', 'picture'])
    w.respond(1, { data: new Uint8Array([9, 8]), mimeType: 'image/jpeg' })
    w.respond(0, { trackId: 'worker' })
    expect(await ids).toEqual({ trackId: 'worker' })
    const p = await pic
    expect(Buffer.isBuffer(p?.data)).toBe(true) // Uint8Array aus dem Worker wird wieder ein Buffer
    expect([...p!.data]).toEqual([9, 8])
  })

  it('gibt Fehler aus dem Worker als Error weiter', async () => {
    const { tags, startTagWorker } = await load()
    const w = new FakeWorker()
    startTagWorker(() => w as unknown as Worker)
    const p = tags.write('/c.flac', {} as never, null)
    w.emit('message', { id: w.posted[0].id, error: { message: 'kaputt', code: 'EBUSY' } })
    await expect(p).rejects.toMatchObject({ message: 'kaputt', code: 'EBUSY' })
  })

  it('startet der Worker nicht, wird offen Gebliebenes im Prozess erledigt – und künftig auch', async () => {
    const { tags, startTagWorker } = await load()
    const spawn = vi.fn(() => new FakeWorker())
    startTagWorker(spawn as unknown as () => Worker)
    const pending = tags.ids('/d.flac')
    const w = spawn.mock.results[0].value as FakeWorker
    w.emit('error', new Error('Cannot find module tagWorker.js'))
    expect(await pending).toEqual({ trackId: 'local:/d.flac' })
    expect(await tags.ids('/e.flac')).toEqual({ trackId: 'local:/e.flac' })
    expect(spawn).toHaveBeenCalledTimes(1)
  })

  it('nach einem Absturz im Betrieb wird ein neuer Worker gestartet', async () => {
    const { tags, startTagWorker } = await load()
    const workers: FakeWorker[] = []
    startTagWorker(() => {
      const w = new FakeWorker()
      workers.push(w)
      return w as unknown as Worker
    })
    const first = tags.ids('/f.flac')
    workers[0].respond(0, { trackId: 'ok' })
    await first
    const second = tags.ids('/g.flac')
    workers[0].emit('exit', 1)
    expect(await second).toEqual({ trackId: 'local:/g.flac' }) // offener Auftrag läuft im Prozess weiter
    const third = tags.ids('/h.flac')
    expect(workers).toHaveLength(2)
    workers[1].respond(0, { trackId: 'neu' })
    expect(await third).toEqual({ trackId: 'neu' })
  })
})
