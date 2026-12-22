import { ArrowUpDown, MountainSnow, Play, Plus, Search, Settings } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { InstallHint, UpdateNotice, isIOS, isStandalone, requestPersistentStorage } from '../../pwa'
import { href, navigate } from '../../router'
import { TRIPS_CHANGED, listTrips } from '../../storage'
import type { Trip } from '../../types'
import {
  Button, IconButton, Notice, PhotoPreview, Screen, Spinner, formatDate, formatDateRange, formatKm, formatMetres,
} from '../../ui'
import { searchTrips } from './search'
import s from './home.module.css'

type Load = { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; trips: Trip[] }

function tripDate(trip: Trip): string {
  if (trip.startAt === null) return `建立於 ${formatDate(trip.createdAt, true)}`
  return formatDateRange(trip.startAt, trip.endAt, true)
}

function Scene({ seed }: { seed: string }) {
  const warm = seed.charCodeAt(0) % 2 === 1

  if (warm) {
    return (
      <svg aria-hidden="true" viewBox="0 0 140 104" preserveAspectRatio="xMidYMid slice">
        <rect width="140" height="104" fill="#F6E2C6" />
        <circle cx="104" cy="34" r="14" fill="#F3C48D" />
        <path d="M0 78 L40 50 L72 72 L106 54 L140 76 L140 104 L0 104 Z" fill="#C7B48F" />
        <path d="M0 90 Q70 76 140 92 L140 104 L0 104 Z" fill="#A89A7F" />
      </svg>
    )
  }

  return (
    <svg aria-hidden="true" viewBox="0 0 140 104" preserveAspectRatio="xMidYMid slice">
      <rect width="140" height="104" fill="#D5E3EA" />
      <path d="M0 70 L34 38 L58 60 L88 26 L140 74 L140 104 L0 104 Z" fill="#A9B4BC" />
      <path d="M88 26 L98 36 L90 40 L82 34 Z" fill="#FBFBF4" />
      <path d="M0 84 Q70 66 140 88 L140 104 L0 104 Z" fill="#87949D" />
    </svg>
  )
}

function TripCover({ trip }: { trip: Trip }) {
  const stats = trip.stats
  const playable = stats && stats.distanceM >= 1

  return (
    <article className={s.trip}>
      <a className={s.tripLink} href={href({ name: 'trip', id: trip.id })}>
        <PhotoPreview photoId={trip.coverPhotoId} className={s.cover} alt={`${trip.title}的封面照片`}>
          <Scene seed={trip.id} />
        </PhotoPreview>
        <div className={s.details}>
          <h2>{trip.title}</h2>
          <p className={s.date}>{tripDate(trip)}</p>
          <p className={s.facts}>
            {stats && stats.distanceM > 0 && <span>{formatKm(stats.distanceM)} 公里</span>}
            {stats && stats.ascentM > 0 && <span>爬升 {formatMetres(stats.ascentM)} 公尺</span>}
            {trip.photoCount > 0 && <span>{trip.photoCount} 張照片</span>}
          </p>
        </div>
      </a>
      {playable && (
        <button
          type="button"
          className={s.quickPlay}
          aria-label={`立體播放：${trip.title}`}
          onClick={() => navigate({ name: 'fly', id: trip.id })}
        >
          <Play size={18} fill="currentColor" aria-hidden="true" />
        </button>
      )}
    </article>
  )
}

// Coming back from a trip puts the user where they were in the list.
const place = { query: '', order: 'newest', scrollY: 0 }

function Collection({ trips }: { trips: Trip[] }) {
  const [query, setQuery] = useState(place.query)
  const [filter, setFilter] = useState(place.query)
  const [order, setOrder] = useState(place.order)
  const input = useRef<HTMLInputElement>(null)
  const matches = searchTrips(trips, filter)

  useEffect(() => {
    place.query = filter
    place.order = order
  }, [filter, order])

  useLayoutEffect(() => {
    if (place.scrollY) window.scrollTo(0, place.scrollY)

    const remember = () => {
      place.scrollY = window.scrollY
    }
    addEventListener('scroll', remember, { passive: true })
    return () => removeEventListener('scroll', remember)
  }, [])

  const search = (text: string) => {
    setQuery(text)
    setFilter(text)
  }

  if (order === 'oldest') {
    matches.reverse()
  } else if (order === 'distance') {
    matches.sort((a, b) => (b.stats?.distanceM ?? 0) - (a.stats?.distanceM ?? 0))
  } else if (order === 'climb') {
    matches.sort((a, b) => (b.stats?.ascentM ?? 0) - (a.stats?.ascentM ?? 0))
  }

  return (
    <>
      <div className={s.tools}>
        <label className={s.search}>
          <Search size={20} aria-hidden="true" />
          <input
            type="search"
            aria-label="搜尋行程"
            placeholder="搜尋山名或日期"
            ref={input}
            value={query}
            onChange={event => {
              // Half-typed Zhuyin or Pinyin matches nothing. Wait for the finished characters.
              const composing = (event.nativeEvent as InputEvent).isComposing
              if (composing) setQuery(event.target.value)
              else search(event.target.value)
            }}
            onCompositionEnd={event => search(event.currentTarget.value)}
          />
        </label>
        <label className={s.sort}>
          <ArrowUpDown size={18} aria-hidden="true" />
          <span>{{ newest: '最新', oldest: '最早', distance: '距離', climb: '爬升' }[order]}</span>
          <select aria-label="行程排序" value={order} onChange={event => setOrder(event.target.value)}>
            <option value="newest">最新優先</option>
            <option value="oldest">最早優先</option>
            <option value="distance">距離最長</option>
            <option value="climb">爬升最多</option>
          </select>
        </label>
      </div>

      {matches.length > 0 ? (
        <section className={s.grid} aria-label="我的行程">
          {matches.map(trip => <TripCover trip={trip} key={trip.id} />)}
        </section>
      ) : (
        <div className={s.noMatch} role="status">
          <p>沒有符合的行程</p>
          <Button
            variant="ghost"
            onClick={event => {
              search('')
              // Only for the keyboard (detail 0): focusing after a tap would open the phone's keyboard.
              if (event.detail === 0) input.current?.focus()
            }}
          >
            清除搜尋
          </Button>
        </div>
      )}
    </>
  )
}

function FirstRun() {
  return (
    <section className={s.welcome} aria-labelledby="first-run">
      <h2 id="first-run" className={s.welcomeTitle}>
        把走過的山，變成一篇日誌
      </h2>
      <p className={s.welcomeText}>不用在山上開這個 App，照平常的方式爬山就好。</p>
      <ol className={s.steps}>
        <li>
          <span className={s.num} aria-hidden="true">
            1
          </span>
          <span>爬山時，用自己的登山 App 記錄路線、用手機或相機拍照。</span>
        </li>
        <li>
          <span className={s.num} aria-hidden="true">
            2
          </span>
          <span>回到家，把 GPX 檔和照片匯入這裡。</span>
        </li>
        <li>
          <span className={s.num} aria-hidden="true">
            3
          </span>
          <span>照片會依拍攝時間放到路線上，得到一篇日誌。</span>
        </li>
      </ol>
      <img className={s.scene} src="./ridgeline.jpg" alt="" />
    </section>
  )
}

function Skeleton() {
  return (
    <div className={s.skeleton}>
      <Spinner label="正在讀取你的回憶" />
    </div>
  )
}

export function HomeScreen() {
  const [load, setLoad] = useState<Load>({ status: 'loading' })
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState !== 'visible') return
      setAttempt(n => n + 1)
    }
    document.addEventListener('visibilitychange', refresh)
    addEventListener(TRIPS_CHANGED, refresh)
    return () => {
      document.removeEventListener('visibilitychange', refresh)
      removeEventListener(TRIPS_CHANGED, refresh)
    }
  }, [])

  useEffect(() => {
    let cancelled = false

    listTrips().then(
      (trips) => {
        if (!cancelled) setLoad({ status: 'ready', trips })
      },
      (error: unknown) => {
        if (!cancelled) setLoad({ status: 'error', message: error instanceof Error ? error.message : '讀取失敗' })
      },
    )

    return () => {
      cancelled = true
    }
  }, [attempt])

  const hasTrips = load.status === 'ready' && load.trips.length > 0

  useEffect(() => {
    if (hasTrips) void requestPersistentStorage()
  }, [hasTrips])

  const retry = () => {
    setLoad({ status: 'loading' })
    setAttempt((n) => n + 1)
  }

  return (
    <Screen wide="page" className={isIOS() && isStandalone() ? `${s.page} ${s.installed}` : s.page}>
      <header className={s.header}>
        <h1 className={s.title}>
          <MountainSnow size={31} aria-hidden="true" />
          登山回憶
        </h1>
        <div className={s.headerActions}>
          <a href={href({ name: 'new' })} className={s.create} aria-label="新的回憶">
            <Plus size={21} aria-hidden="true" />
            <span>新的回憶</span>
          </a>
          <IconButton label="設定" href={href({ name: 'settings' })}>
            <Settings size={22} aria-hidden="true" />
          </IconButton>
        </div>
      </header>

      <UpdateNotice />

      {load.status === 'loading' && <Skeleton />}

      {load.status === 'error' && (
        <Notice
          tone="error"
          title="讀不到你的回憶"
          action={
            <Button variant="dark" onClick={retry}>
              再試一次
            </Button>
          }
        >
          {load.message}
        </Notice>
      )}

      {load.status === 'ready' && load.trips.length === 0 && <FirstRun />}

      {load.status === 'ready' && load.trips.length > 0 && <Collection trips={load.trips} />}

      <InstallHint />
    </Screen>
  )
}
