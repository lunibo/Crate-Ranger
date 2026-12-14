import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ResumeInfo } from '../src/main/downloads/queue'

vi.mock('electron', () => ({ nativeImage: { createFromBuffer: () => ({ isEmpty: () => true }) } }))
vi.mock('../src/main/i18n', () => ({ t: (k: string) => k, formatDateTime: (d: string) => d }))
const { transfer } = await import('../src/main/downloads/downloader')

/** Datei-Server wie Google Cloud Storage: ETag, Range-Anfragen, abgelaufene Links, langsames Ausliefern. */
const server = {
  content: randomBytes(256 * 1024),
  etag: '"v1"',
  ignoreRange: false,
  /** Bytes pro 5 ms (zum Pausieren mittendrin) */
  slow: 0,
  requests: [] as { path: string; range?: string }[]
}
let http: Server
let base = ''

beforeAll(async () => {
  http = createServer((req, res) => {
    server.requests.push({ path: req.url ?? '', range: req.headers.range })
    if (req.url?.startsWith('/expired')) {
      res.writeHead(403).end('expired')
      return
    }
    const full = server.content
    const m = /^bytes=(\d+)-$/.exec(req.headers.range ?? '')
    let body = full
    if (m && !server.ignoreRange) {
      const start = Number(m[1])
      if (start >= full.length) {
        res.writeHead(416, { 'Content-Range': `bytes */${full.length}` }).end()
        return
      }
      body = full.subarray(start)
      res.writeHead(206, { ETag: server.etag, 'Content-Length': body.length, 'Content-Range': `bytes ${start}-${full.length - 1}/${full.length}` })
    } else {
      res.writeHead(200, { ETag: server.etag, 'Content-Length': body.length })
    }
    if (!server.slow) {
      res.end(body)
      return
    }
    let pos = 0
    const tick = (): void => {
      if (res.destroyed) return
      res.write(body.subarray(pos, pos + server.slow))
      pos += server.slow
      if (pos >= body.length) res.end()
      else setTimeout(tick, 5)
    }
    tick()
  })
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`
})
afterAll(() => http.close())
beforeEach(() => {
  server.content = randomBytes(256 * 1024)
  server.etag = '"v1"'
  server.ignoreRange = false
  server.slow = 0
  server.requests = []
})

function setup(saved?: Partial<ResumeInfo>) {
  const partial = join(mkdtempSync(join(tmpdir(), 'cr-transfer-')), 'track.partial.flac')
  const resumes: (ResumeInfo | undefined)[] = []
  const ctrl = new AbortController()
  let link = 0
  const deps = {
    fetch: (url: string, init: RequestInit) => fetch(url, init),
    newLink: vi.fn(async () => ({ url: `${base}/file?link=${++link}`, expires: Date.now() + 3600_000 }))
  }
  const ctx = {
    signal: ctrl.signal,
    setStatus: vi.fn(),
    progress: vi.fn(),
    setResume: (r: ResumeInfo | undefined) => resumes.push(r),
    pausing: () => ctrl.signal.aborted
  }
  const info = saved ? ({ partial, ...saved } as ResumeInfo) : undefined
  return { partial, resumes, ctrl, deps, ctx, info, last: () => resumes[resumes.length - 1] }
}

describe('Download fortsetzen', () => {
  it('lädt normal herunter und merkt sich währenddessen Link, ETag und Größe', async () => {
    const s = setup()
    await transfer(s.deps, s.partial, undefined, s.ctx)
    expect(readFileSync(s.partial).equals(server.content)).toBe(true)
    expect(s.deps.newLink).toHaveBeenCalledTimes(1)
    expect(s.resumes.some((r) => r?.etag === '"v1"' && r.total === server.content.length)).toBe(true)
    // Nach dem Laden wird getaggt → nicht mehr fortsetzbar, Link bleibt
    expect(s.last()).toEqual({ partial: s.partial, url: `${base}/file?link=1`, expires: expect.any(Number) })
  })

  it('pausiert mittendrin und setzt mit demselben Link per Range fort', async () => {
    server.slow = 16 * 1024
    const s = setup()
    const run = transfer(s.deps, s.partial, undefined, s.ctx)
    while (!existsSync(s.partial) || statSync(s.partial).size < 64 * 1024) await new Promise((r) => setTimeout(r, 5))
    s.ctrl.abort()
    await expect(run).rejects.toMatchObject({ name: 'AbortError' })
    const have = statSync(s.partial).size
    expect(have).toBeGreaterThan(0)
    expect(have).toBeLessThan(server.content.length)

    server.slow = 0
    const r = setup()
    await transfer(r.deps, s.partial, s.last(), r.ctx)
    expect(r.deps.newLink).not.toHaveBeenCalled() // kein neuer Encoding-Aufruf
    expect(server.requests.at(-1)?.range).toBe(`bytes=${have}-`)
    expect(readFileSync(s.partial).equals(server.content)).toBe(true)
    expect(r.ctx.progress).toHaveBeenCalledWith(have, server.content.length)
  })

  it('holt bei abgelaufenem Link einen neuen und lädt trotzdem nur den Rest', async () => {
    const s = setup({ url: `${base}/file?link=old`, expires: Date.now() - 1000, etag: '"v1"', total: server.content.length })
    writeFileSync(s.partial, server.content.subarray(0, 1000))
    await transfer(s.deps, s.partial, s.info, s.ctx)
    expect(s.deps.newLink).toHaveBeenCalledTimes(1)
    expect(server.requests.map((r) => r.range)).toEqual(['bytes=1000-'])
    expect(readFileSync(s.partial).equals(server.content)).toBe(true)
  })

  it('wird der gespeicherte Link abgelehnt, gibt es einmal einen neuen', async () => {
    const s = setup({ url: `${base}/expired`, expires: Date.now() + 3600_000, etag: '"v1"', total: server.content.length })
    writeFileSync(s.partial, server.content.subarray(0, 5000))
    await transfer(s.deps, s.partial, s.info, s.ctx)
    expect(s.deps.newLink).toHaveBeenCalledTimes(1)
    expect(readFileSync(s.partial).equals(server.content)).toBe(true)
  })

  it('lädt von vorn, wenn sich die Datei auf dem Server geändert hat (anderes ETag)', async () => {
    const s = setup({ url: `${base}/file`, expires: Date.now() + 3600_000, etag: '"old"', total: server.content.length })
    writeFileSync(s.partial, randomBytes(4000))
    await transfer(s.deps, s.partial, s.info, s.ctx)
    expect(server.requests.map((r) => r.range)).toEqual(['bytes=4000-', undefined])
    expect(readFileSync(s.partial).equals(server.content)).toBe(true)
  })

  it('lädt von vorn, wenn der Server Range ignoriert', async () => {
    server.ignoreRange = true
    const s = setup({ url: `${base}/file`, expires: Date.now() + 3600_000, etag: '"v1"', total: server.content.length })
    writeFileSync(s.partial, server.content.subarray(0, 3000))
    await transfer(s.deps, s.partial, s.info, s.ctx)
    expect(readFileSync(s.partial).equals(server.content)).toBe(true)
  })

  it('ohne ETag/Größe wird eine vorhandene Teildatei nicht fortgesetzt', async () => {
    const s = setup({ url: `${base}/file`, expires: Date.now() + 3600_000 })
    writeFileSync(s.partial, randomBytes(3000))
    await transfer(s.deps, s.partial, s.info, s.ctx)
    expect(server.requests.map((r) => r.range)).toEqual([undefined])
    expect(s.deps.newLink).not.toHaveBeenCalled()
    expect(readFileSync(s.partial).equals(server.content)).toBe(true)
  })

  it('ist die Teildatei schon vollständig, wird sie neu geladen (Server meldet 416)', async () => {
    const s = setup({ url: `${base}/file`, expires: Date.now() + 3600_000, etag: '"v1"', total: server.content.length })
    writeFileSync(s.partial, server.content)
    await transfer(s.deps, s.partial, s.info, s.ctx)
    expect(server.requests.map((r) => r.range)).toEqual([`bytes=${server.content.length}-`, undefined])
    expect(readFileSync(s.partial).equals(server.content)).toBe(true)
  })
})
