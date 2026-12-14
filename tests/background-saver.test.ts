import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { backgroundSaver } from '../src/main/jsonFile'

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

describe('backgroundSaver', () => {
  it('fasst Änderungen zusammen und schreibt danach im Hintergrund', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'cr-save-')), 'sub', 'data.json')
    let data = { n: 1 }
    const saver = backgroundSaver(file, () => data, 30)
    saver.schedule()
    data = { n: 2 }
    saver.schedule()
    expect(existsSync(file)).toBe(false) // noch nichts geschrieben
    await sleep(120)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ n: 2 })
    expect(existsSync(`${file}.bg.tmp`)).toBe(false)
  })

  it('flush schreibt sofort; ein älterer Hintergrund-Schreibvorgang überschreibt das nicht', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'cr-save-')), 'data.json')
    let data: { n: number; pad?: string } = { n: 1, pad: 'x'.repeat(2_000_000) }
    const saver = backgroundSaver(file, () => data, 1)
    saver.schedule()
    await sleep(5) // Hintergrund-Schreiben läuft an
    data = { n: 2 }
    saver.flush()
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ n: 2 })
    await sleep(150)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ n: 2 })
  })
})
