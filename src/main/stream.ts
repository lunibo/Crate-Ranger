import type { Protocol } from 'electron'
import type { SoundScoutApi } from './api/client'
import { t } from './i18n'

export const STREAM_SCHEME = 'stream'
/** Adresse, unter der der Player einen Track streamt (läuft über handleStreamProtocol) */
export const streamSrc = (trackId: string): string => `${STREAM_SCHEME}://track/${encodeURIComponent(trackId)}`

const cache = new Map<string, { url: string; expires: number }>()

function expiryOf(url: string): number {
  try {
    const e = Number(new URL(url).searchParams.get('Expires'))
    if (e > 0) return e * 1000
  } catch {
    /* ignore */
  }
  return Date.now() + 30 * 60_000
}

/** Liefert die signierte Audio-URL (eingeloggt MP3 320, sonst 30-s-Vorschau). */
export async function resolveStreamUrl(api: SoundScoutApi, trackId: string, force = false): Promise<string> {
  const hit = cache.get(trackId)
  if (!force && hit && hit.expires - Date.now() > 5 * 60_000) return hit.url
  const url = await api.resolveRedirect(`/track/${encodeURIComponent(trackId)}/stream`)
  const u = new URL(url)
  if (u.protocol !== 'https:') throw new Error(t('errors.unexpectedStreamUrl'))
  cache.set(trackId, { url, expires: expiryOf(url) })
  return url
}

export function clearStreamCache(): void {
  cache.clear()
}

const PASS_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges']

/**
 * stream://track/<id> – reicht den Audio-Stream der signierten URL an den Player durch (inkl. HTTP-Range zum Spulen).
 * Läuft bewusst über den Hauptprozess, damit der tatsächlich geladene Traffic gezählt werden kann.
 * Abgelaufene Signatur → URL einmal neu auflösen.
 */
export function handleStreamProtocol(target: Protocol, api: SoundScoutApi): void {
  target.handle(STREAM_SCHEME, async (req) => {
    const u = new URL(req.url)
    const trackId = decodeURIComponent(u.pathname.replace(/^\//, ''))
    if (u.hostname !== 'track' || !trackId) return new Response('not found', { status: 404 })
    const range = req.headers.get('range')
    try {
      for (const force of [false, true]) {
        const url = await resolveStreamUrl(api, trackId, force)
        // no-store: sonst kämen wiederholte Abschnitte aus dem HTTP-Cache und würden fälschlich als Traffic gezählt
        const res = await api.fetchAbsolute(url, { headers: range ? { Range: range } : {}, cache: 'no-store' }, 'stream')
        if (!force && (res.status === 400 || res.status === 401 || res.status === 403)) {
          await res.body?.cancel().catch(() => {})
          continue
        }
        const headers = new Headers()
        for (const h of PASS_HEADERS) {
          const v = res.headers.get(h)
          if (v) headers.set(h, v)
        }
        return new Response(res.body, { status: res.status, headers })
      }
    } catch {
      /* unten */
    }
    return new Response('stream failed', { status: 502 })
  })
}
