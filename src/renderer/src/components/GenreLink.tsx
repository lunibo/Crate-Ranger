import { Fragment, useMemo, type MouseEvent } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { genreDistribution } from '../lib/api'

/** Katalog gefiltert auf ein Genre */
export const genreHref = (id: string, title: string): string => `/browse?genres=${id}&title=${encodeURIComponent(title)}`

/**
 * Genre-Name → ID. Tracklisten und Hörstatistik kennen nur die Namen; die Genre-Verteilung
 * (gleicher Query-Key wie im Katalog, also meist schon im Cache) liefert die IDs dazu.
 */
function useGenreIds(): Map<string, string> {
  const dist = useQuery({ queryKey: ['genre-dist'], queryFn: genreDistribution, staleTime: 3600_000 })
  return useMemo(() => new Map((dist.data ?? []).map((g) => [g.Title.toLowerCase(), g.ID])), [dist.data])
}

const stop = (e: MouseEvent): void => e.stopPropagation()

/** Genre als Link in den Katalog; ohne bekannte ID nur Text */
export function GenreLink({ name, id, className }: { name: string; id?: string; className?: string }) {
  const ids = useGenreIds()
  const gid = id ?? ids.get(name.toLowerCase())
  if (!gid) return <span className={className}>{name}</span>
  return <Link className={className} to={genreHref(gid, name)} onClick={stop} onDoubleClick={stop}>{name}</Link>
}

/** Mehrere Genres, kommagetrennt */
export function GenreLinks({ names }: { names: string[] }) {
  const ids = useGenreIds()
  return (
    <>
      {names.map((name, i) => {
        const gid = ids.get(name.toLowerCase())
        return (
          <Fragment key={name}>
            {i > 0 && ', '}
            {gid ? <Link to={genreHref(gid, name)} onClick={stop} onDoubleClick={stop}>{name}</Link> : name}
          </Fragment>
        )
      })}
    </>
  )
}
