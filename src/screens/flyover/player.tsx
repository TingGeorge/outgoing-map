import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react'
import { mapContainer } from '../../map/maplibre'
import { NLSC_ATTRIBUTION, TERRAIN_ATTRIBUTION } from '../../map/sources'
import { goBack, guardBack } from '../../router'
import { getPhotoUrl } from '../../storage'
import {
  Button,
  CloseIcon,
  ConfirmDialog,
  Dialog,
  DownloadIcon,
  IconButton,
  NextIcon,
  Notice,
  PauseIcon,
  PlayIcon,
  Polaroid,
  PrevIcon,
  ReplayIcon,
  ShareIcon,
  Spinner,
  VideoIcon,
  calendarDate,
  dayNumber,
  formatDateRange,
  formatKm,
  formatMetres,
  formatTime,
  toast,
} from '../../ui'
import { SPEEDS, startFlight, type FailReason, type Flight, type FlightState, type Speed } from './engine'
import { hudSteps, type HudSteps } from './flight'
import { recordFlight, videoFileName, videoFormat, videoSeconds, type VideoRecording } from './video'
import type { FlightData } from './index'
import s from './flyover.module.css'

const W = 330
const H = 56
const START_WAIT_MS = 8000

const FAILURE: Record<FailReason, { title: string; text: string }> = {
  webgl: { title: '這台裝置無法顯示立體畫面', text: '瀏覽器沒有開啟 WebGL，或這台裝置不支援。可以回到日誌看照片與平面地圖。' },
  network: { title: '立體畫面需要網路連線', text: '地形和空拍影像要從網路載入。連上網路後再試一次。' },
  map: { title: '立體畫面載入失敗', text: '地圖沒有順利開啟，請稍後再試一次。' },
}

const plain = (html: string) => html.replace(/<[^>]*>/g, '')

function clock(seconds: number) {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

function about(seconds: number) {
  const m = Math.floor(seconds / 60)
  const sec = seconds % 60
  return m ? `${m} 分${sec ? ` ${sec} 秒` : '鐘'}` : `${sec} 秒`
}

function sizeLabel(bytes: number) {
  return bytes >= 1_000_000 ? `${(bytes / 1_000_000).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1000))} KB`
}

type Video =
  | { phase: 'ask' }
  | { phase: 'recording'; fraction: number; seconds: number }
  | { phase: 'done'; file: File; url: string; share: boolean }
  | null

function profileShape(data: FlightData) {
  const { profile, path } = data
  const ys = new Float32Array(W + 1)

  if (!profile || profile.maxEleM - profile.minEleM < 1) {
    ys.fill(H - 16)
  } else {
    const span = profile.maxEleM - profile.minEleM
    const pts = profile.samples
    let j = 0

    for (let x = 0; x <= W; x++) {
      const d = (x / W) * path.totalM
      while (j < pts.length - 2 && pts[j + 1]!.distanceM < d) j++

      const a = pts[j]!
      const b = pts[Math.min(j + 1, pts.length - 1)]!
      const k = b.breakBefore ? Number(d >= b.distanceM) : b.distanceM > a.distanceM ? Math.min(Math.max((d - a.distanceM) / (b.distanceM - a.distanceM), 0), 1) : 0
      ys[x] = H - 8 - ((a.ele + (b.ele - a.ele) * k - profile.minEleM) / span) * (H - 16)
    }
  }

  if (profile?.samples.some((p) => p.breakBefore)) {
    const parts: { x: number; y: number }[][] = [[]]
    for (const p of profile.samples) {
      if (p.breakBefore) parts.push([])
      const x = (p.distanceM / path.totalM) * W
      const y = H - 8 - ((p.ele - profile.minEleM) / (profile.maxEleM - profile.minEleM || 1)) * (H - 16)
      parts.at(-1)!.push({ x, y })
    }
    const paths = parts.map((part) => part.map((p, i) => `${i ? 'L' : 'M'}${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' '))
    const area = parts.map((part, i) => `${paths[i]} L${part.at(-1)!.x} ${H} L${part[0]!.x} ${H} Z`).join(' ')
    return { ys, line: paths.join(' '), area }
  }

  let line = `M0 ${ys[0]!.toFixed(1)}`
  for (let x = 2; x <= W; x += 2) line += ` L${x} ${ys[x]!.toFixed(1)}`

  return { ys, line, area: `${line} L${W} ${H} L0 ${H} Z` }
}

function flightClock(ms: number, multiDay: boolean) {
  if (!multiDay) return formatTime(ms)
  const { month, day } = calendarDate(ms)
  return `${month}/${day} ${formatTime(ms)}`
}

function PhotoPop({ photo, onOpen, multiDay }: { photo: Photo; onOpen: () => void; multiDay: boolean }) {
  const url = usePhotoUrl(photo.id)

  return (
    <button
      type="button"
      className={s.pop}
      aria-label="放大這張照片"
      style={{ '--shot-ratio': (photo.width || 4) / (photo.height || 3) } as CSSProperties}
      data-photo-id={photo.id}
      onClick={onOpen}
    >
      <Polaroid
        alt={photo.caption || '沿途的照片'}
        src={url}
        caption={photo.caption || undefined}
        meta={<>{flightClock(photo.takenAt, multiDay)}{photo.locationNote && '　' + photo.locationNote}</>}
        tilt={0}
      />
    </button>
  )
}

type Photo = FlightData['stops'][number]

function usePhotoUrl(id: string) {
  const [url, setUrl] = useState<string>()

  useEffect(() => {
    let live = true
    const made: string[] = []

    const fetchSize = async (size: 'thumb' | 'full') => {
      const u = await getPhotoUrl(id, size).catch(() => undefined)
      if (!u) return
      if (!live) return URL.revokeObjectURL(u)
      made.push(u)
      setUrl(u)
    }

    void fetchSize('thumb').then(() => {
      if (live) void fetchSize('full')
    })

    return () => {
      live = false
      made.forEach((u) => URL.revokeObjectURL(u))
      setUrl(undefined)
    }
  }, [id])

  return url
}

function Lightbox({ photo, onClose }: { photo: Photo; onClose: () => void }) {
  const url = usePhotoUrl(photo.id)
  const ref = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    if (ref.current && !ref.current.open) ref.current.showModal()
  }, [])

  return (
    <dialog
      ref={ref}
      className={s.lightbox}
      aria-label="照片"
      onClick={onClose}
      onCancel={(e) => {
        e.preventDefault()
        onClose()
      }}
    >
      {url && <img src={url} alt={photo.caption || '沿途的照片'} />}
      {photo.caption && <p className={s.lightboxCaption}>{photo.caption}</p>}
      <button type="button" className={s.lightboxClose} aria-label="關閉照片" onClick={onClose}>
        <CloseIcon size={20} />
      </button>
    </dialog>
  )
}

export function Player({ tripId, data }: { tripId: string; data: FlightData | null }) {
  const [attempt, setAttempt] = useState(0)
  const [phase, setPhase] = useState<'loading' | 'ready' | FailReason>('loading')
  const [trouble, setTrouble] = useState(false)
  const [troubleHidden, setTroubleHidden] = useState(false)
  const [flight, setFlight] = useState<FlightState>({ playing: false, ended: false, active: -1, shown: -1 })
  const [shownPhoto, setShownPhoto] = useState(-1)
  const [leaving, setLeaving] = useState(false)
  const [enlarged, setEnlarged] = useState(false)
  const [speed, setSpeed] = useState<Speed>(1)
  const [video, setVideo] = useState<Video>(null)
  const [discarding, setDiscarding] = useState(false)

  const mapRef = useRef<HTMLDivElement>(null)
  const topRef = useRef<HTMLDivElement>(null)
  const cardRef = useRef<HTMLDivElement>(null)
  const distanceRef = useRef<HTMLSpanElement>(null)
  const clockRef = useRef<HTMLSpanElement>(null)
  const eleRef = useRef<HTMLSpanElement>(null)
  const sliderRef = useRef<HTMLDivElement>(null)
  const clipRef = useRef<SVGRectElement>(null)
  const knobRef = useRef<HTMLSpanElement>(null)
  const popRef = useRef<HTMLDivElement>(null)
  const leaderRef = useRef<SVGPathElement>(null)
  const engine = useRef<Flight | null>(null)
  const fractionRef = useRef(0)
  const drag = useRef<{ resume: boolean; atEnd: boolean } | null>(null)
  const recBarRef = useRef<HTMLDivElement>(null)
  const exportRef = useRef<HTMLButtonElement>(null)
  const lastVideo = useRef<NonNullable<Video>['phase']>(undefined)
  const speedRef = useRef<Speed>(1)
  const recordingRef = useRef(false)
  const recording = useRef<VideoRecording | null>(null)
  const format = useMemo(videoFormat, [])
  const multiDay = useMemo(() => {
    if (!data) return false
    const dates = [data.trip.startAt, data.trip.endAt, ...data.stops.map(p => p.takenAt)]
    return new Set(dates.filter(t => t !== null).map(dayNumber)).size > 1
  }, [data])
  const recordingNow = video?.phase === 'recording'

  const shape = useMemo(() => (data ? profileShape(data) : null), [data])

  useEffect(() => {
    const card = cardRef.current
    const root = card?.parentElement
    if (!card || !root) return
    // Re-read the controls after layout. The engine resizes the map on window resize first.
    const size = () => {
      root.style.setProperty('--card-top', `${card.getBoundingClientRect().top}px`)
      engine.current?.relayout()
    }
    const observer = new ResizeObserver(size)
    observer.observe(root)
    observer.observe(card)
    size()
    return () => observer.disconnect()
  }, [data, recordingNow])
  const clipId = `flight-clip-${attempt}`
  const close = () => goBack({ name: 'trip', id: tripId })

  useEffect(() => {
    if (!data || !shape || !mapRef.current) return

    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches
    const last = { distanceM: -1, minute: -1, eleM: -1, percent: -1, x: -1 }
    const steps: HudSteps = { distanceM: 0, eleM: NaN, minute: NaN }
    const pointer = { pop: null as HTMLDivElement | null, x: NaN, y: NaN, next: 0 }
    let shownPhoto: Photo | undefined

    setPhase('loading')

    const f = startFlight(mapRef.current, data.path, data.timeline, data.stops, reduced, {
      ready: () => setPhase('ready'),
      fail: (reason) => setPhase(reason),
      tileTrouble: setTrouble,
      state: (next) => {
        shownPhoto = data.stops[next.shown]
        setFlight(next)
        if (next.shown >= 0) {
          setShownPhoto(next.shown)
          setLeaving(false)
        } else {
          setLeaving(true)
        }
      },
      insets: () =>
        recordingRef.current
          ? { top: 96, bottom: recBarRef.current ? innerHeight - recBarRef.current.getBoundingClientRect().top : 120 }
          : {
              top: topRef.current ? topRef.current.getBoundingClientRect().bottom : 80,
              bottom: cardRef.current ? innerHeight - cardRef.current.getBoundingClientRect().top : 240,
            },
      frame: (info) => {
        fractionRef.current = info.fraction

        hudSteps(info.distanceM, info.eleM, shownPhoto ? (shownPhoto.takenAt ?? NaN) : info.time, steps)

        if (!Object.is(steps.distanceM, last.distanceM) && distanceRef.current) {
          last.distanceM = steps.distanceM
          distanceRef.current.textContent = formatKm(steps.distanceM)
          distanceRef.current.dataset.distanceM = String(steps.distanceM)
        }

        const minute = steps.minute
        if (!Object.is(minute, last.minute) && clockRef.current) {
          last.minute = minute
          clockRef.current.textContent = Number.isNaN(minute) ? '' : flightClock(minute, multiDay)
          clockRef.current.parentElement!.hidden = Number.isNaN(minute)
        }

        if (!Object.is(steps.eleM, last.eleM) && eleRef.current) {
          last.eleM = steps.eleM
          eleRef.current.textContent = Number.isNaN(steps.eleM) ? '海拔不詳' : `海拔 ${formatMetres(steps.eleM)} 公尺`
        }

        const x = Math.round(info.fraction * W * 2) / 2
        if (!sliderRef.current) {
          last.x = last.percent = last.distanceM = -1
        } else if (x !== last.x) {
          last.x = x
          clipRef.current?.setAttribute('width', String(x))
          knobRef.current?.style.setProperty('--x', String(x / W))
          knobRef.current?.style.setProperty('--y', String(shape.ys[Math.round(x)]! / H))
        }

        const percent = Math.round(info.fraction * 100)
        if (percent !== last.percent && sliderRef.current) {
          last.percent = percent
          sliderRef.current.setAttribute('aria-valuenow', String(percent))
          sliderRef.current.setAttribute('aria-valuetext', `已走 ${formatKm(steps.distanceM)} 公里`)
        }

        const leader = leaderRef.current
        const pop = popRef.current
        if (!leader) return

        if (Number.isNaN(info.stopX) || !pop) {
          if (pointer.pop) leader.setAttribute('d', '')
          pointer.pop = null
          return
        }

        const now = performance.now()
        const still = Math.abs(info.stopX - pointer.x) < 0.5 && Math.abs(info.stopY - pointer.y) < 0.5
        if (pop === pointer.pop && still && now < pointer.next) return

        pointer.next = now + 150
        pointer.pop = pop
        pointer.x = info.stopX
        pointer.y = info.stopY

        // A projected GPS point can be off screen or hidden under the controls.
        const target = document.elementFromPoint(info.stopX, info.stopY)
        if (!mapRef.current?.contains(target)) {
          return leader.setAttribute('d', '')
        }

        const box = pop.getBoundingClientRect()
        const ax = box.left + box.width * 0.55
        const ay = box.bottom - 6
        const dx = info.stopX - ax
        const dy = info.stopY - ay
        const len = Math.hypot(dx, dy)
        if (len < 24) return leader.setAttribute('d', '')

        const ex = info.stopX - (dx / len) * 14
        const ey = info.stopY - (dy / len) * 14
        leader.setAttribute('d', `M${ax.toFixed(1)} ${ay.toFixed(1)} Q${(ax + dx * 0.15).toFixed(1)} ${(ay + dy * 0.7).toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`)
      },
    })

    engine.current = f
    f.setSpeed(speedRef.current)

    const onVisibility = () => {
      if (!document.hidden) return
      if (recordingRef.current) stopVideo('切到別的畫面時沒辦法錄影，這次的錄影已取消。')
      f.pause()
    }
    document.addEventListener('visibilitychange', onVisibility)

    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      recording.current?.cancel()
      recording.current = null
      f.destroy()
      engine.current = null
    }
  }, [data, shape, attempt])

  useEffect(() => {
    const f = engine.current
    if (!recordingNow || !f || !format || !data) return

    recordingRef.current = true
    f.restart()
    f.relayout()

    let play = 0
    const giveUpAt = performance.now() + START_WAIT_MS

    // Back at the start, the picture has to load again. Do not film the holes.
    const waiting = window.setInterval(() => {
      if (!f.tilesLoaded() && performance.now() < giveUpAt) return
      clearInterval(waiting)

      recording.current = recordFlight(
        f,
        format,
        {
          title: data.trip.title,
          subtitle: formatDateRange(data.trip.startAt, data.trip.endAt),
          stops: data.stops.map((p) => ({
            caption: p.caption,
            meta: flightClock(p.takenAt, multiDay),
            locationNote: p.locationNote,
            url: async () => (await getPhotoUrl(p.id, 'full')) ?? getPhotoUrl(p.id, 'thumb'),
          })),
          attribution: [`影像 ${plain(NLSC_ATTRIBUTION)}`, plain(TERRAIN_ATTRIBUTION)],
          status: (info) => `已走 ${formatKm(info.distanceM)} 公里${Number.isNaN(info.eleM) ? '' : `・海拔 ${formatMetres(info.eleM)} 公尺`}`,
        },
        {
          progress: (fraction, seconds) => setVideo((v) => (v?.phase === 'recording' ? { phase: 'recording', fraction, seconds } : v)),
          done: (blob) => {
            const file = new File([blob], videoFileName(data.trip.title, data.trip.startAt ?? data.trip.createdAt, format.ext), { type: format.type })
            let share = false
            try {
              share = navigator.canShare?.({ files: [file] }) ?? false
            } catch {}
            setVideo({ phase: 'done', file, url: URL.createObjectURL(file), share })
          },
          fail: () => stopVideo('影片沒有錄成功，請再試一次。', 'error'),
        },
      )
      play = window.setTimeout(() => f.play(), 600)
    }, 300)

    return () => {
      clearInterval(waiting)
      clearTimeout(play)
      recordingRef.current = false
      recording.current?.cancel()
      recording.current = null
      engine.current?.relayout()
    }
  }, [recordingNow])

  // Back closes what is on top first: the enlarged photo, the recording, then the finished video.
  const backLayer = enlarged || recordingNow || video?.phase === 'done'
  const onBack = useRef(() => {})
  onBack.current = () => {
    if (enlarged) setEnlarged(false)
    else if (recordingNow) stopVideo('已取消錄影。')
    else setDiscarding(!discarding)
  }

  useLayoutEffect(() => {
    if (!backLayer) return
    const release = guardBack(() => onBack.current())
    return () => release()
  }, [backLayer])

  const wasEnlarged = useRef(false)
  useEffect(() => {
    if (wasEnlarged.current && !enlarged) popRef.current?.querySelector('button')?.focus()
    wasEnlarged.current = enlarged
  }, [enlarged])

  const videoUrl = video?.phase === 'done' ? video.url : null
  useEffect(() => {
    if (!videoUrl) return
    return () => URL.revokeObjectURL(videoUrl)
  }, [videoUrl])

  const videoPhase = video?.phase
  useEffect(() => {
    const was = lastVideo.current
    lastVideo.current = videoPhase
    if (videoPhase === 'recording') recBarRef.current?.querySelector('button')?.focus()
    else if (!videoPhase && (was === 'recording' || was === 'done')) exportRef.current?.focus()
  }, [videoPhase])

  useEffect(() => {
    if (phase === 'ready' || phase === 'loading') return
    if (recordingRef.current) stopVideo()
    else setVideo((v) => (v?.phase === 'ask' ? null : v))
  }, [phase])

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      const target = e.target as HTMLElement
      const onControl = target.closest('button, a, [role="slider"], input, textarea')

      if (e.key === 'Escape') {
        if (video && video.phase !== 'recording') return
        e.preventDefault()
        if (recordingNow) stopVideo('已取消錄影。')
        else if (enlarged) setEnlarged(false)
        else close()
        return
      }

      // Alt or Cmd with an arrow is the browser's own Back and Forward.
      if (enlarged || video || phase !== 'ready' || e.altKey || e.metaKey || e.ctrlKey) return

      if (e.key === ' ' && !onControl) {
        e.preventDefault()
        if (!e.repeat) engine.current?.toggle()
      } else if (e.key === 'ArrowLeft' && !target.closest('[role="slider"]')) {
        e.preventDefault()
        engine.current?.prev()
      } else if (e.key === 'ArrowRight' && !target.closest('[role="slider"]')) {
        e.preventDefault()
        engine.current?.next()
      }
    }

    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  })

  const seekAt = (e: PointerEvent<HTMLDivElement>) => {
    const box = e.currentTarget.getBoundingClientRect()
    if (!box.width) return
    const fraction = (e.clientX - box.left) / box.width
    if (drag.current) drag.current.atEnd = fraction >= 1
    engine.current?.seek(fraction)
  }

  const finishDrag = () => {
    if (drag.current?.resume && !drag.current.atEnd) engine.current?.play()
    drag.current = null
  }

  const onSliderKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowLeft: -0.02, ArrowDown: -0.02, ArrowRight: 0.02, ArrowUp: 0.02, PageDown: -0.1, PageUp: 0.1 }[e.key]
    if (step === undefined && e.key !== 'Home' && e.key !== 'End') return

    e.preventDefault()
    e.stopPropagation()
    engine.current?.pause()
    engine.current?.seek(e.key === 'Home' ? 0 : e.key === 'End' ? 1 : fractionRef.current + step!)
  }

  const openPhoto = () => {
    if (recordingRef.current) return
    engine.current?.pause()
    setEnlarged(true)
  }

  const changeSpeed = (next: Speed) => {
    speedRef.current = next
    setSpeed(next)
    engine.current?.setSpeed(next)
  }

  const cycleSpeed = () => changeSpeed(SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length]!)

  const askVideo = () => {
    engine.current?.pause()
    setEnlarged(false)
    setVideo({ phase: 'ask' })
  }

  function stopVideo(message?: string, tone?: 'error') {
    recording.current?.cancel()
    recording.current = null
    engine.current?.pause()
    setVideo(null)
    if (message) toast(message, tone ? { tone } : undefined)
  }

  const deliverVideo = async (file: File, share: boolean) => {
    if (share) {
      try {
        // No title: the iPhone would save it next to the video as a second file, text.txt.
        await navigator.share({ files: [file] })
        setVideo(null)
        return
      } catch (e) {
        if ((e as Error).name === 'AbortError') return
      }
    }

    const url = URL.createObjectURL(file)
    const a = document.createElement('a')
    a.href = url
    a.download = file.name
    a.rel = 'noopener'
    document.body.append(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 60_000)

    setVideo(null)
    toast(`已下載 ${file.name}`, { tone: 'success' })
  }

  const stops = data?.stops ?? []
  const photo = shownPhoto >= 0 ? stops[shownPhoto] : undefined
  const shown = flight.shown >= 0 ? stops[flight.shown] : undefined
  const ready = phase === 'ready'
  const failed = phase !== 'loading' && phase !== 'ready'
  const counter = stops.length === 0 ? null : flight.active >= 0 ? `第 ${flight.active + 1} 張，共 ${stops.length} 張` : `共 ${stops.length} 張照片`

  return (
    <div
      className={s.root}
      data-state={flight.ended ? 'ended' : flight.playing ? 'playing' : 'paused'}
      data-phase={phase}
      data-recording={recordingNow ? '' : undefined}
    >
      <h1 className="visually-hidden">立體播放{data ? `：${data.trip.title}` : ''}</h1>

      <div ref={mapRef} key={attempt} className={mapContainer} inert={recordingNow} />

      {ready && (
        <>
          <svg className={s.leaderLayer} aria-hidden="true">
            <path ref={leaderRef} className={s.leader} d="" />
          </svg>

          {photo && !enlarged && (
            <div
              key={photo.id}
              ref={popRef}
              className={leaving ? s.popOut : s.popIn}
              onAnimationEnd={() => {
                if (leaving) setShownPhoto(-1)
              }}
            >
              <PhotoPop key={photo.id} photo={photo} onOpen={openPhoto} multiDay={multiDay} />
            </div>
          )}
        </>
      )}

      <div ref={topRef} className={s.top} hidden={recordingNow}>
        <IconButton label="關閉播放" onClick={close}>
          <CloseIcon size={20} />
        </IconButton>
        {data && (
          <div className={s.pill}>
            <span hidden>
              <span ref={clockRef} />
              <span className={s.dot} aria-hidden="true" />
            </span>
            <span ref={eleRef} />
          </div>
        )}
      </div>

      {ready && trouble && !troubleHidden && !recordingNow && (
        <div className={s.trouble}>
          <Notice tone="warning" onDismiss={() => setTroubleHidden(true)}>網路不穩，部分地形或空拍影像沒有載入。立體畫面需要網路連線。</Notice>
        </div>
      )}

      {data && shape && !recordingNow && (
        <div ref={cardRef} className={s.card} inert={!ready}>
          <div className={s.cardHead}>
            <div className={s.title}>{shown?.caption || data.trip.title}</div>
            {counter && (
              <div className={s.counter} aria-live="polite">
                {counter}
              </div>
            )}
          </div>

          <div className={s.distance}>
            已走 <span ref={distanceRef} data-distance-m="0">0.0</span> 公里，全程 {formatKm(data.path.totalM)} 公里
          </div>

          <div
            ref={sliderRef}
            className={s.scrubber}
            role="slider"
            tabIndex={0}
            aria-label="播放進度與海拔剖面"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={0}
            onKeyDown={onSliderKey}
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId)
              drag.current = { resume: engine.current?.playing() ?? false, atEnd: false }
              engine.current?.pause()
              seekAt(e)
            }}
            onPointerMove={(e) => drag.current && seekAt(e)}
            onPointerUp={finishDrag}
            onPointerCancel={finishDrag}
            onLostPointerCapture={finishDrag}
          >
            <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
              <defs>
                <clipPath id={clipId}>
                  <rect ref={clipRef} x="0" y="0" width="0" height={H} />
                </clipPath>
              </defs>
              <path d={shape.area} className={s.areaAll} />
              <g clipPath={`url(#${clipId})`}>
                <path d={shape.area} className={s.areaDone} />
                <path d={shape.line} className={s.lineDone} vectorEffect="non-scaling-stroke" />
              </g>
            </svg>
            <span ref={knobRef} className={s.knob} style={{ '--x': 0, '--y': shape.ys[0]! / H } as CSSProperties} aria-hidden="true" />
          </div>

          <div className={s.controls}>
            <button type="button" className={`${s.side} ${s.speed}`} aria-label={`播放速度 ${speed} 倍`} title="切換播放速度" onClick={cycleSpeed}>
              {speed}×
            </button>

            {stops.length > 0 && (
              <button type="button" className={s.side} aria-label="上一張照片" disabled={flight.active < 0 && flight.shown < 0} onClick={() => engine.current?.prev()}>
                <PrevIcon size={20} />
              </button>
            )}

            {flight.ended ? (
              <button type="button" className={s.main} aria-label="重新播放" title="重新播放" onClick={() => engine.current?.play()}>
                <ReplayIcon size={26} />
              </button>
            ) : (
              <button type="button" className={s.main} aria-label={flight.playing ? '暫停' : '播放'} onClick={() => engine.current?.toggle()}>
                {flight.playing ? <PauseIcon size={24} /> : <PlayIcon size={24} />}
              </button>
            )}

            {stops.length > 0 && (
              <button type="button" className={s.side} aria-label="下一張照片" disabled={flight.active + 1 >= stops.length} onClick={() => engine.current?.next()}>
                <NextIcon size={20} />
              </button>
            )}

            {format ? (
              <button ref={exportRef} type="button" className={s.side} aria-label="匯出影片" title="匯出影片" onClick={askVideo}>
                <VideoIcon size={20} />
              </button>
            ) : (
              <span className={s.spacer} aria-hidden="true" />
            )}
          </div>

          <p className={s.credit}>
            <span dangerouslySetInnerHTML={{ __html: `影像 ${NLSC_ATTRIBUTION}` }} />
            <span dangerouslySetInnerHTML={{ __html: TERRAIN_ATTRIBUTION }} />
          </p>
        </div>
      )}

      {recordingNow && (
        <>
          <div className={s.shield} />
          <div ref={recBarRef} className={s.recBar} role="group" aria-label="錄製影片">
            <span className={s.recDot} aria-hidden="true" />
            <div className={s.recText}>
              <strong>正在錄製影片</strong>
              <span>
                {clock(video.seconds)}・{Math.round(video.fraction * 100)}%
              </span>
            </div>
            <Button variant="ghost" onClick={() => stopVideo('已取消錄影。')}>
              取消
            </Button>
            <span className={s.recProgress} style={{ transform: `scaleX(${video.fraction})` }} aria-hidden="true" />
          </div>
        </>
      )}

      {data && format && (
        <Dialog
          open={video?.phase === 'ask'}
          onClose={() => setVideo(null)}
          title="匯出成影片"
          actions={
            <>
              <Button variant="ghost" onClick={() => setVideo(null)}>
                取消
              </Button>
              <Button variant="dark" icon={<VideoIcon size={20} />} onClick={() => setVideo({ phase: 'recording', fraction: 0, seconds: 0 })}>
                開始錄影
              </Button>
            </>
          }
        >
          <p>會從頭播放一次，同時錄成影片，可以存下來或分享給朋友。錄影時請停在這個畫面，保持螢幕方向不變。</p>
          <fieldset className={s.speeds}>
            <legend>影片速度</legend>
            {SPEEDS.map((n) => (
              <label key={n} className={s.speedOption}>
                <input type="radio" name="video-speed" checked={speed === n} onChange={() => changeSpeed(n)} />
                <strong>{n}×</strong>
                <span>約 {about(videoSeconds(data.timeline.duration, n))}</span>
              </label>
            ))}
          </fieldset>
        </Dialog>
      )}

      {video?.phase === 'done' && (
        <Dialog
          open
          onClose={() => setDiscarding(true)}
          title="影片做好了"
          actions={
            <>
              <Button variant="ghost" onClick={() => setDiscarding(true)}>
                關閉
              </Button>
              {video.share && (
                <Button variant="ghost" icon={<DownloadIcon size={20} />} onClick={() => void deliverVideo(video.file, false)}>
                  下載
                </Button>
              )}
              <Button
                variant="dark"
                icon={video.share ? <ShareIcon size={20} /> : <DownloadIcon size={20} />}
                onClick={() => void deliverVideo(video.file, video.share)}
              >
                {video.share ? '分享影片' : '下載影片'}
              </Button>
            </>
          }
        >
          {/* iOS shows a black box until a time is asked for. */}
          <video className={s.preview} src={`${video.url}#t=0.1`} controls playsInline muted aria-label="影片預覽" />
          <p className={s.fileLine}>
            {video.file.name}（{sizeLabel(video.file.size)}）
          </p>
        </Dialog>
      )}

      <ConfirmDialog
        open={discarding}
        danger
        title="不保留這段影片？"
        message="影片還沒有存下來，關閉後要重新錄一次。"
        confirmLabel="不保留"
        cancelLabel="回去"
        onConfirm={() => {
          setDiscarding(false)
          setVideo(null)
        }}
        onCancel={() => setDiscarding(false)}
      />

      {phase === 'loading' && (
        <div className={s.veil}>
          <Spinner label="載入中" />
          <p>正在載入地形與空拍影像…</p>
        </div>
      )}

      {failed && (
        <div className={s.veil}>
          <div className={s.failure}>
            <Notice
              tone="error"
              title={FAILURE[phase].title}
              action={
                <div className={s.failActions}>
                  {phase !== 'webgl' && (
                    <Button variant="dark" onClick={() => setAttempt((n) => n + 1)}>
                      再試一次
                    </Button>
                  )}
                  <Button variant="ghost" onClick={close}>
                    回到日誌
                  </Button>
                </div>
              }
            >
              {FAILURE[phase].text}
            </Notice>
          </div>
        </div>
      )}

      {enlarged && photo && <Lightbox photo={photo} onClose={() => setEnlarged(false)} />}
    </div>
  )
}
