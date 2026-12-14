import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

export function readJson<T>(path: string, fallback: T): T {
  try {
    if (!existsSync(path)) return fallback
    return JSON.parse(readFileSync(path, 'utf8')) as T
  } catch {
    return fallback
  }
}

/** Atomisch schreiben (tmp + rename), damit ein Absturz keine halbe Datei hinterlässt. */
export function writeJsonAtomic(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 1), 'utf8')
  renameSync(tmp, path)
}

/** Verzögertes Speichern, fasst viele Änderungen zusammen. */
export function debounced(fn: () => void, ms: number): { schedule(): void; flush(): void } {
  let timer: NodeJS.Timeout | null = null
  return {
    schedule() {
      if (timer) return
      timer = setTimeout(() => {
        timer = null
        fn()
      }, ms)
    },
    flush() {
      if (timer) clearTimeout(timer)
      timer = null
      fn()
    }
  }
}

/**
 * Speichert im Hintergrund: Änderungen werden `ms` lang gesammelt und dann asynchron geschrieben,
 * damit der Hauptprozess (IPC, Cover, Wiedergabe) nicht auf die Platte wartet – wichtig bei
 * mehreren MB großen Dateien wie library.json, die während Downloads ständig gespeichert werden.
 * `flush()` schreibt sofort und synchron (beim Beenden); ältere Hintergrund-Schreibvorgänge verfallen dann.
 */
export function backgroundSaver(path: string, data: () => unknown, ms: number): { schedule(): void; flush(): void } {
  let timer: NodeJS.Timeout | null = null
  let gen = 0
  let chain: Promise<void> = Promise.resolve()
  const tmp = `${path}.bg.tmp`
  const writeInBackground = (): void => {
    const my = ++gen
    const json = JSON.stringify(data())
    chain = chain.then(async () => {
      if (my !== gen) return // inzwischen gibt es neuere Daten
      try {
        await mkdir(dirname(path), { recursive: true })
        await writeFile(tmp, json, 'utf8')
        if (my === gen) await rename(tmp, path)
      } catch (e) {
        console.warn('[save]', path, e)
      }
    })
  }
  return {
    schedule() {
      if (timer) return
      timer = setTimeout(() => {
        timer = null
        writeInBackground()
      }, ms)
    },
    flush() {
      if (timer) clearTimeout(timer)
      timer = null
      gen++
      writeJsonAtomic(path, data())
    }
  }
}
