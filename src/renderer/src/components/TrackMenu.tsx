import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import { addToPlaylist, createPlaylist, errorMessage, myPlaylists, type TrackLite } from '../lib/api'
import { fmtDateTime } from '../lib/format'
import { queryClient } from '../lib/queryClient'
import { downloadTracks, localFile, toast, useAuth, useLibrary } from '../lib/stores'
import { usePlayer } from '../player/player'
import { filterPlaylists, fold } from '@shared/playlistSearch'
import { PopupMenu, type MenuPos } from './PopupMenu'

export type { MenuPos }
type SubView = 'list' | 'create'
type Anchor = { item: DOMRect; menu: DOMRect }

function refreshPlaylist(id: string): void {
  void queryClient.invalidateQueries({ queryKey: ['my-playlists'] })
  void queryClient.invalidateQueries({ queryKey: ['playlist', id] })
  void queryClient.invalidateQueries({ queryKey: ['playlist-tracks', id] })
}

/**
 * Untermenü „Zur Playlist hinzufügen“: klappt neben dem Hauptmenü auf (rechts, sonst links), mit Suche,
 * Pfeiltasten-Auswahl und „Neue Playlist“. Liegt per Portal im body und ist über `data-menu-ext`
 * für PopupMenu trotzdem „innen“ (Klicks/Scrollen darin schließen das Menü nicht).
 */
function PlaylistSubmenu({ track, anchor, onEnter, onLock, onDone }: {
  track: TrackLite
  anchor: Anchor
  onEnter: () => void
  /** true, solange das Untermenü nicht durch Hovern im Hauptmenü zugehen soll (Eingabe begonnen) */
  onLock: (locked: boolean) => void
  onDone: () => void
}) {
  const { t } = useTranslation()
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<MenuPos | null>(null)
  const [view, setView] = useState<SubView>('list')
  const [name, setName] = useState('')
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const [busy, setBusy] = useState(false)
  const lists = useQuery({ queryKey: ['my-playlists'], queryFn: myPlaylists })
  // Favoriten sind intern auch eine Playlist – dafür gibt es das Herz
  const own = (lists.data?.Data ?? []).filter((p) => !p.IsFavorite)
  const matches = filterPlaylists(own, query)
  const exact = own.some((p) => fold(p.Name) === fold(query))
  const activeRef = useRef<HTMLButtonElement>(null)
  // Effekte mit Block-Körper: scrollIntoView liefert in neueren Chromium-Versionen ein Promise,
  // das React sonst als Aufräumfunktion aufrufen würde (→ „destroy is not a function“, leeres Fenster)
  useEffect(() => {
    setActive(0)
  }, [query])
  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: 'nearest' })
  }, [active])
  useEffect(() => {
    onLock(view === 'create' || busy || query.trim() !== '')
  }, [view, busy, query, onLock])

  // Neben das Hauptmenü setzen, erste Zeile auf Höhe von „Zur Playlist hinzufügen“, im Fenster halten
  useLayoutEffect(() => {
    if (!ref.current) return
    const { width, height } = ref.current.getBoundingClientRect()
    const m = 8
    const gap = 4
    let x = anchor.menu.right + gap
    if (x + width > window.innerWidth - m) x = Math.max(m, anchor.menu.left - width - gap)
    const y = Math.max(m, Math.min(anchor.item.top - 7, window.innerHeight - height - m))
    setPos({ x, y })
  }, [anchor, view, matches.length, lists.isLoading])

  const addTo = async (id: string, playlistName: string): Promise<void> => {
    setBusy(true)
    try {
      await addToPlaylist(id, track.trackId)
      toast('success', t('playlistMenu.added', { title: track.title, playlist: playlistName }), 2500)
      refreshPlaylist(id)
      onDone()
    } catch (e) {
      toast('error', t('playlistMenu.addFailed', { playlist: playlistName, error: errorMessage(e) }))
      setBusy(false)
    }
  }

  const create = async (newName = name): Promise<void> => {
    const n = newName.trim()
    if (!n || busy) return
    setBusy(true)
    let id: string
    try {
      id = await createPlaylist(n)
    } catch (e) {
      toast('error', t('playlistMenu.createFailed', { error: errorMessage(e) }))
      setBusy(false)
      return
    }
    try {
      await addToPlaylist(id, track.trackId)
      toast('success', t('playlistMenu.created', { playlist: n, title: track.title }), 2500)
    } catch (e) {
      toast('error', t('playlistMenu.addFailed', { playlist: n, error: errorMessage(e) }))
    }
    refreshPlaylist(id)
    onDone()
  }

  const content = view === 'create' ? (
    <>
      <button className="menu-item menu-back" onClick={() => setView('list')}>‹ {t('trackMenu.back')}</button>
      <div className="menu-sep" />
      <form
        className="menu-form"
        onSubmit={(e) => {
          e.preventDefault()
          void create()
        }}
      >
        <input
          className="input"
          autoFocus
          maxLength={200}
          placeholder={t('playlistMenu.namePlaceholder')}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <button type="submit" className="btn btn-primary btn-sm" disabled={!name.trim() || busy}>
          {busy ? <span className="spinner small" /> : t('playlistMenu.createButton')}
        </button>
      </form>
    </>
  ) : (
    <>
      <div className="menu-form">
        <input
          className="input"
          autoFocus
          placeholder={t('playlistMenu.search')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault()
              const d = e.key === 'ArrowDown' ? 1 : -1
              setActive((i) => (matches.length ? (i + d + matches.length) % matches.length : 0))
            } else if (e.key === 'Enter') {
              e.preventDefault()
              const p = matches[active]
              if (p && !busy) void addTo(p.ID, p.Name)
              else if (query.trim() && !exact) void create(query)
            }
          }}
        />
      </div>
      {query.trim() && !exact ? (
        <button className="menu-item" disabled={busy} onClick={() => void create(query)}>
          + {t('playlistMenu.createNamed', { name: query.trim() })}
        </button>
      ) : (
        <button className="menu-item" onClick={() => { setName(query); setView('create') }}>+ {t('playlistMenu.create')}</button>
      )}
      <div className="menu-sep" />
      <div className="menu-scroll">
        {lists.isLoading ? (
          <div className="menu-item disabled">{t('playlistMenu.loading')}</div>
        ) : lists.isError ? (
          <div className="menu-item disabled">{t('playlistMenu.loadFailed')}</div>
        ) : own.length === 0 ? (
          <div className="menu-item disabled">{t('playlistMenu.empty')}</div>
        ) : matches.length === 0 ? (
          <div className="menu-item disabled">{t('playlistMenu.noMatch')}</div>
        ) : (
          matches.map((p, i) => (
            <button
              key={p.ID}
              ref={i === active ? activeRef : undefined}
              className={`menu-item ${i === active ? 'active' : ''}`}
              disabled={busy}
              onMouseEnter={() => setActive(i)}
              onClick={() => void addTo(p.ID, p.Name)}
            >
              {p.Name}
            </button>
          ))
        )}
      </div>
    </>
  )

  return createPortal(
    <div
      ref={ref}
      className="menu context-menu submenu"
      data-menu-ext=""
      role="menu"
      // Zum Ausmessen erst außerhalb des Fensters (nicht visibility:hidden – sonst greift autoFocus nicht)
      style={pos ? { left: pos.x, top: pos.y } : { left: -10000, top: 0 }}
      onMouseEnter={onEnter}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => { e.preventDefault(); e.stopPropagation() }}
    >
      {content}
    </div>,
    document.body
  )
}

/**
 * Track-Menü (⋯-Button in Tabellenzeilen, Rechtsklick auf Zeilen und auf den laufenden Track im Player).
 * Mit `at` als Kontextmenü an der Mausposition (im Fenster gehalten), sonst unter dem ⋯-Button.
 * „Zur Playlist hinzufügen“ öffnet beim Hovern (oder Klick) ein Untermenü daneben.
 */
export function TrackMenu({ track, at, onClose }: { track: TrackLite; at?: MenuPos; onClose: () => void }) {
  const { t } = useTranslation()
  const nav = useNavigate()
  // Nur Aktionen – kein Abo auf den Player-Zustand (der ändert sich beim Abspielen mehrmals pro Sekunde)
  const player = usePlayer.getState()
  const snap = useLibrary((s) => s.snap)
  const loggedIn = useAuth((s) => !!s.state?.loggedIn)
  const local = localFile(snap, track.trackId)

  // Untermenü: öffnet beim Hovern über den Eintrag, schließt kurz nachdem die Maus auf einen anderen
  // Eintrag im Hauptmenü wechselt (Verzögerung, damit der Weg schräg ins Untermenü nicht schließt)
  const [sub, setSub] = useState<Anchor | null>(null)
  const subItemRef = useRef<HTMLButtonElement>(null)
  const closeTimer = useRef<number | undefined>(undefined)
  const subLocked = useRef(false)
  const cancelClose = useCallback(() => {
    window.clearTimeout(closeTimer.current)
    closeTimer.current = undefined
  }, [])
  const openSub = (): void => {
    cancelClose()
    const item = subItemRef.current
    const menu = item?.closest('.menu')
    if (item && menu && !sub) setSub({ item: item.getBoundingClientRect(), menu: menu.getBoundingClientRect() })
  }
  const scheduleClose = (): void => {
    if (!sub || subLocked.current || closeTimer.current !== undefined) return
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = undefined
      setSub(null)
    }, 300)
  }
  const lock = useCallback((v: boolean) => {
    subLocked.current = v
  }, [])
  useEffect(() => cancelClose, [cancelClose])

  const act = (fn: () => void) => () => {
    fn()
    onClose()
  }

  return (
    <PopupMenu at={at} onClose={onClose}>
      <div
        onMouseOver={(e) => {
          if (!(e.target as Element).closest('.menu-sub')) scheduleClose()
        }}
      >
        <button className="menu-item" onClick={act(() => player.playNext(track))}>{t('trackMenu.playNext')}</button>
        <button className="menu-item" onClick={act(() => player.addToQueue([track]))}>{t('trackMenu.addToQueue')}</button>
        {loggedIn && (
          <button
            ref={subItemRef}
            className={`menu-item menu-sub ${sub ? 'open' : ''}`}
            aria-haspopup="menu"
            aria-expanded={!!sub}
            onMouseEnter={openSub}
            onClick={openSub}
          >
            {t('trackMenu.addToPlaylist')} <span className="menu-arrow">›</span>
          </button>
        )}
        <button className="menu-item" onClick={act(() => nav(`/similar/${track.trackId}`))}>{t('trackMenu.similar')}</button>
        <button className="menu-item" onClick={act(() => nav(`/track/${track.trackId}`))}>{t('trackMenu.details')}</button>
        <button className="menu-item" onClick={act(() => nav(`/release/${track.releaseId}`))}>{t('trackMenu.goToRelease')}</button>
        <div className="menu-sep" />
        {track.preRelease ? (
          <div className="menu-item disabled">{t('preRelease.availableFrom', { date: fmtDateTime(track.releaseDate) })}</div>
        ) : (
          <>
            <button className="menu-item" onClick={act(() => void downloadTracks([track], 'FLAC'))}>{t('download.asFormat', { format: 'FLAC' })}</button>
            <button className="menu-item" onClick={act(() => void downloadTracks([track], 'MP3_320'))}>{t('download.asFormat', { format: 'MP3 320' })}</button>
            <button className="menu-item" onClick={act(() => void downloadTracks([track], 'WAV'))}>{t('download.asFormat', { format: 'WAV' })}</button>
          </>
        )}
        {local && (
          <>
            <button className="menu-item" onClick={act(() => void downloadTracks([track], undefined, true))}>{t('download.redownload')}</button>
            <button className="menu-item" onClick={act(() => void window.ss.shell.showItem(local))}>{t('common.showInExplorer')}</button>
          </>
        )}
        <button className="menu-item" onClick={act(() => void window.ss.shell.openExternal(`https://www.soundscout.com/player/music/${track.trackId}`))}>
          {t('trackMenu.openOnSoundScout')}
        </button>
      </div>
      {sub && <PlaylistSubmenu track={track} anchor={sub} onEnter={cancelClose} onLock={lock} onDone={onClose} />}
    </PopupMenu>
  )
}
