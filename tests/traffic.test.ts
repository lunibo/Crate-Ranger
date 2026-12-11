import { describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { computeFieldReport, makePeriod } from '@shared/fieldReport'
import { meterResponse, TrafficMeter } from '../src/main/stats/traffic'

const at = (y: number, m: number, d: number, h = 12): number => new Date(y, m - 1, d, h).getTime()

describe('TrafficMeter', () => {
  it('summiert pro Tag und Kategorie und überlebt einen Neustart', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'traffic-')), 'traffic.json')
    let now = at(2026, 12, 10)
    const m = new TrafficMeter(file, () => true, () => now)
    m.add('stream', 1000)
    m.add('stream', 500)
    m.add('api', 20)
    now = at(2026, 12, 11)
    m.add('download', 40_000_000)
    m.add('cover', 0)
    m.add('cover', -5)
    m.flush()
    const again = new TrafficMeter(file).list().sort((a, b) => a.day.localeCompare(b.day))
    expect(again).toEqual([
      { day: '2026-12-10', stream: 1500, download: 0, cover: 0, api: 20 },
      { day: '2026-12-11', stream: 0, download: 40_000_000, cover: 0, api: 0 }
    ])
  })

  it('zählt nichts, wenn Statistiken aus sind, und löscht die Datei', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'traffic-')), 'traffic.json')
    let enabled = false
    const m = new TrafficMeter(file, () => enabled)
    m.add('stream', 1000)
    expect(m.list()).toEqual([])
    enabled = true
    m.add('stream', 1000)
    m.flush()
    expect(existsSync(file)).toBe(true)
    m.clear()
    expect(m.list()).toEqual([])
    expect(existsSync(file)).toBe(false)
  })
})

describe('meterResponse', () => {
  it('zählt nur die tatsächlich gelesenen Bytes', async () => {
    let seen = 0
    const body = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        ctrl.enqueue(new Uint8Array(1000))
      }
    })
    const res = meterResponse(new Response(body, { status: 206, headers: { 'Content-Range': 'bytes 0-9999/10000' } }), (n) => (seen += n))
    expect(res.status).toBe(206)
    expect(res.headers.get('content-range')).toBe('bytes 0-9999/10000')
    const reader = res.body!.getReader()
    await reader.read()
    await reader.read()
    await reader.cancel() // Player bricht ab (Spulen/Überspringen)
    expect(seen).toBeGreaterThanOrEqual(2000)
    expect(seen).toBeLessThan(10_000)
  })

  it('liefert den Inhalt unverändert', async () => {
    let seen = 0
    const res = meterResponse(new Response('{"ok":true}', { headers: { 'Content-Type': 'application/json' } }), (n) => (seen += n))
    expect(await res.json()).toEqual({ ok: true })
    expect(seen).toBe(11)
  })

  it('nimmt bei komprimierten Antworten die Content-Length (Bytes auf der Leitung)', async () => {
    let seen = 0
    const res = meterResponse(
      new Response('x'.repeat(5000), { headers: { 'Content-Encoding': 'gzip', 'Content-Length': '120' } }),
      (n) => (seen += n)
    )
    await res.text()
    expect(seen).toBe(120)
  })
})

describe('Field Report: Traffic', () => {
  const traffic = [
    { day: '2025-12-30', stream: 5, download: 0, cover: 0, api: 1 },
    { day: '2026-03-01', stream: 100, download: 2000, cover: 10, api: 3 },
    { day: '2026-12-31', stream: 50, download: 0, cover: 0, api: 2 }
  ]

  it('summiert nur Tage im Zeitraum und merkt sich den ersten erfassten Tag', () => {
    const w = computeFieldReport({ plays: [], events: [], downloads: [], traffic }, makePeriod('year', at(2026, 6, 1)))
    expect(w.traffic).toEqual({ total: 2165, stream: 150, download: 2000, cover: 10, api: 5, since: new Date(2025, 11, 30).getTime() })
  })

  it('ohne erfasste Daten (ältere Version) ist since null', () => {
    const w = computeFieldReport({ plays: [], events: [], downloads: [] }, makePeriod('all'))
    expect(w.traffic.since).toBeNull()
    expect(w.traffic.total).toBe(0)
  })
})
