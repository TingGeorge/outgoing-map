import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import type { GeoJSONSource, Map as MlMap, Marker } from 'maplibre-gl'
import { distanceM, nearestOnRoute, photoPin, photoPosition, sampleAtDistance, SNAP_TO_ROUTE_M } from '../../core'
import { getKey, validateKey } from '../../key'
import { loadMapLibre, mapContainer, type MapLibre } from '../../map/maplibre'
import { flatStyle, routeLayers } from '../../map/sources'
import { getPhotoUrl } from '../../storage'
import type { LatLon, Photo, PoiOnRoute, Route } from '../../types'
import { CloseIcon, ExpandIcon, IconButton, Notice, Spinner, formatMetres } from '../../ui'
import { photoAlt } from './text'
import { routeSections } from './sections'
import { release } from './urls'
import s from './journal.module.css'

export type Problem = 'load' | 'webgl' | 'key' | 'offline'

export type Scrub = (distanceM: number | null) => void

interface Props {
  route: Route
  photos: Photo[]
  pois: PoiOnRoute[]
  expanded: boolean
  onExpand: () => void
  onCollapse: () => void
  onOpenPhoto: (id: string) => void
  scrub: RefObject<Scrub | null>
  controls: ReactNode
  unavailable: boolean
  onProblem: (problem: Problem | null) => void
}

const ROUTE_SOURCE = 'route'

const LOCALE = {
  'CooperativeGesturesHandler.WindowsHelpText': '按住 Ctrl 再捲動，就能縮放地圖',
  'CooperativeGesturesHandler.MacHelpText': '按住 ⌘ 再捲動，就能縮放地圖',
  'CooperativeGesturesHandler.MobileHelpText': '用兩指移動地圖，或按放大鈕',
}

function padding(expanded: boolean, map?: MlMap) {
  const attribution = map?.getContainer().querySelector<HTMLElement>('.maplibregl-ctrl-attrib')?.offsetHeight ?? 0

  const area = map?.getContainer().parentElement
  const button = area?.querySelector<HTMLElement>(`.${s.fitPhotos}`) ?? area?.querySelector<HTMLElement>(`.${s.controls}`)
  const top = button && area ? Math.min(button.offsetTop + button.offsetHeight + 28, area.clientHeight * 0.46) : 96
  return expanded
    ? { top, bottom: Math.max(64, attribution + 30), left: 64, right: 64 }
    : { top, bottom: Math.max(76, attribution + 62), left: 52, right: 52 }
}

type Bounds = [west: number, south: number, east: number, north: number]

function bounds(route: Route, photos: Photo[], all: boolean): Bounds {
  const area: Bounds = [Infinity, Infinity, -Infinity, -Infinity]
  const extend = ({ lon, lat }: LatLon) => {
    area[0] = Math.min(area[0], lon)
    area[1] = Math.min(area[1], lat)
    area[2] = Math.max(area[2], lon)
    area[3] = Math.max(area[3], lat)
  }

  route.points.forEach(extend)
  // A photo taken back home should not shrink a hike to a dot.
  for (const photo of photos) {
    const at = photoPosition(photo)
    if (!at) continue
    if (all || !route.points.length || !photo.gps || (nearestOnRoute(route, at)?.offsetM ?? Infinity) <= SNAP_TO_ROUTE_M) extend(at)
  }
  return area
}

function fit(map: MlMap, area: Bounds, expanded: boolean) {
  if (area[0] === area[2] && area[1] === area[3]) {
    map.jumpTo({ center: [area[0], area[1]], zoom: 14 })
    return
  }
  map.fitBounds(area, { padding: padding(expanded, map), maxZoom: 16, animate: false })
}

function el(className: string | undefined) {
  const node = document.createElement('div')
  node.className = className ?? ''
  return node
}

interface Entry {
  marker: Marker
  box: HTMLElement
  badge?: HTMLElement
  flip?: boolean
  load?: () => void
}

const PLACES = [s.flipped, s.toLeft, s.toRight].filter((c): c is string => !!c)

const overlaps = (a: DOMRect, b: DOMRect) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top

const shown = (entries: Entry[]) => entries.filter((e) => e.marker.getElement().style.visibility !== 'hidden').map((e) => e.box.getBoundingClientRect())

// ponytail: greedy O(n²) overlap scan over marker rects after each move; fine for a few hundred markers, a grid bucket would be the upgrade.
function thin(entries: Entry[], blockers: DOMRect[], area?: DOMRect) {
  const kept: { rect: DOMRect; entry?: Entry; hidden: number }[] = blockers.map((rect) => ({ rect, hidden: 0 }))

  for (const entry of entries) entry.marker.getElement().style.visibility = ''

  const outside = area && { rect: area, hidden: 0 }
  const overlap = (r: DOMRect) =>
    kept.find(({ rect }) => overlaps(r, rect)) ?? (outside && (r.left < area.left || r.right > area.right || r.top < area.top || r.bottom > area.bottom) ? outside : undefined)

  for (const entry of entries) {
    const places = entry.flip ? PLACES : []
    let r: DOMRect | undefined
    let hit: (typeof kept)[number] | undefined

    for (const place of ['', ...places]) {
      entry.box.classList.remove(...places)
      if (place) entry.box.classList.add(place)
      r = entry.box.getBoundingClientRect()
      hit = overlap(r)
      if (!hit) break
    }

    if (!hit) {
      entry.load?.()
      kept.push({ rect: r!, entry, hidden: 0 })
      continue
    }

    if (places.length) entry.box.classList.remove(...places)
    entry.marker.getElement().style.visibility = 'hidden'
    if (entry.badge && hit.entry?.badge) hit.hidden++
  }

  for (const { entry, hidden } of kept) {
    if (!entry?.badge) continue
    entry.badge.textContent = hidden ? `+${hidden}` : ''
    entry.badge.hidden = hidden === 0
  }
}

function chrome(section: Element | null | undefined): DOMRect[] {
  if (!section) return []

  const nodes = section.querySelectorAll(`.${s.controls} button, .${s.controls} a, .${s.expand}, .${s.fitPhotos}, .maplibregl-ctrl-attrib`)
  return Array.from(nodes, (n) => n.getBoundingClientRect()).filter((r) => r.width > 0)
}

// Keep the recorded sections visible while the GPU is busy or WebGL isn't available.
function RoutePreview({ route, area, loading }: { route: Route; area: Bounds; loading: boolean }) {
  const trace = useMemo(() => {
    const [west, south, east, north] = area
    const cos = Math.cos(((south + north) / 2) * Math.PI / 180)
    const scale = 1000 / Math.max((east - west) * cos, north - south, 1e-8)
    const width = Math.max(1, (east - west) * cos * scale)
    const height = Math.max(1, (north - south) * scale)
    const lines = routeSections(route).filter(section => section.length > 1).map((section) => {
      const step = Math.max(1, Math.ceil(section.length / 2000))
      return section.filter((_, i) => i % step === 0 || i === section.length - 1)
        .map(p => `${Math.round((p.lon - west) * cos * scale)},${Math.round((north - p.lat) * scale)}`).join(' ')
    })
    return { width, height, lines }
  }, [route, area])

  return (
    <div className={s.loadingMap}>
      {trace.lines.length > 0 && (
        <svg role="img" aria-label="路線預覽" viewBox={`0 0 ${trace.width} ${trace.height}`}>
          {trace.lines.map((points, i) => (
            <polyline key={i} points={points} vectorEffect="non-scaling-stroke" fill="none" stroke="currentColor" strokeWidth="4" strokeLinecap="round" strokeLinejoin="round" />
          ))}
        </svg>
      )}
      {loading ? <Spinner label="載入路線地圖" /> : <span>{trace.lines.length ? '路線預覽' : '地圖無法顯示'}</span>}
    </div>
  )
}

export function MapHero({ route, photos, pois, expanded, onExpand, onCollapse, onOpenPhoto, scrub, controls, unavailable, onProblem }: Props) {
  const container = useRef<HTMLDivElement>(null)
  const mapRef = useRef<{ map: MlMap; lib: MapLibre } | null>(null)
  const [ready, setReady] = useState(false)
  const [showAll, setShowAll] = useState(false)
  const movedByUser = useRef(false)

  const hike = useMemo(() => bounds(route, photos, false), [route, photos])
  const entire = useMemo(() => bounds(route, photos, true), [route, photos])
  const pins = useMemo(() => photos.map(photo => photoPin(route, photo)), [route, photos])
  const hasRemote = pins.some(p => p.nearest && p.nearest.offsetM > SNAP_TO_ROUTE_M)
  const area = showAll ? entire : hike
  const areaKey = area.join(',')
  const latest = useRef({ route, area, expanded, onOpenPhoto })
  latest.current = { route, area, expanded, onOpenPhoto }

  useEffect(() => {
    onProblem(null)
    let cancelled = false
    let map: MlMap | undefined
    let observer: ResizeObserver | undefined

    void (async () => {
      let lib: MapLibre

      try {
        lib = await loadMapLibre()
      } catch {
        if (!cancelled) onProblem('load')
        return
      }

      if (cancelled || !container.current) return

      const key = getKey() ?? ''

      try {
        map = new lib.Map({
          container: container.current,
          style: flatStyle(key),
          attributionControl: false,
          cooperativeGestures: true,
          dragRotate: false,
          pitchWithRotate: false,
          touchPitch: false,
          maxPitch: 0,
          locale: LOCALE,
          bounds: latest.current.area,
          fitBoundsOptions: { padding: padding(false), maxZoom: 16 },
        })
      } catch {
        onProblem('webgl')
        return
      }

      const m = map
      m.touchZoomRotate.disableRotation()
      m.keyboard.disableRotation()
      m.addControl(new lib.AttributionControl({ compact: false, customAttribution: '' }), 'bottom-right')

      let checked = false
      let offline = false

      m.on('error', (e) => {
        if (cancelled || checked || (e as { sourceId?: string }).sourceId !== 'outdoors') return
        checked = true

        // Let the local route render before probing the tile server again.
        setTimeout(() => {
          if (cancelled) return
          void validateKey(key).then((result) => {
            if (cancelled || result === 'valid') return
            offline = result !== 'invalid'
            onProblem(offline ? 'offline' : 'key')
          })
        }, 1000)
      })

      // A tile that arrives means the network is back.
      m.on('sourcedata', (e) => {
        if (cancelled || !offline || e.sourceId !== 'outdoors' || !e.tile) return
        offline = false
        checked = false
        onProblem(null)
      })

      m.on('movestart', (e) => {
        if (e.originalEvent) movedByUser.current = true
      })

      m.on('webglcontextlost', () => !cancelled && onProblem('webgl'))
      m.on('webglcontextrestored', () => !cancelled && onProblem(null))

      // Local geometry and photo pins must not wait for remote raster requests.
      m.once('style.load', () => {
        if (cancelled) return
        m.addSource(ROUTE_SOURCE, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } })
        for (const layer of routeLayers(ROUTE_SOURCE)) m.addLayer(layer)

        mapRef.current = { map: m, lib }
        setReady(true)
      })

      observer = new ResizeObserver(() => {
        m.resize()
        // A collapsing address bar also resizes the map. Keep the place the user moved to.
        if (mapRef.current && !movedByUser.current) fit(m, latest.current.area, latest.current.expanded)
      })
      observer.observe(container.current)
    })()

    return () => {
      cancelled = true
      observer?.disconnect()
      map?.remove()
      mapRef.current = null
    }
  }, [])

  useEffect(() => {
    const current = mapRef.current
    if (!ready || !current) return

    const lines = routeSections(route).filter(section => section.length > 1).map((section) => section.map((p) => [p.lon, p.lat]))
    const source = current.map.getSource(ROUTE_SOURCE) as GeoJSONSource | undefined
    const geometry = lines.length > 1 ? ({ type: 'MultiLineString', coordinates: lines } as const) : ({ type: 'LineString', coordinates: lines[0] ?? [] } as const)
    source?.setData(lines.length ? { type: 'Feature', properties: {}, geometry } : { type: 'FeatureCollection', features: [] })

    movedByUser.current = false
    fit(current.map, latest.current.area, latest.current.expanded)
  }, [ready, route, areaKey])

  useEffect(() => {
    const current = mapRef.current
    if (!ready || !current) return

    const { map, lib } = current
    const entries: Entry[] = []
    const urls: [string, HTMLImageElement][] = []
    let stale = false

    const photoEntries: Entry[] = []
    const poiEntries: Entry[] = []

    const add = (node: HTMLElement, lon: number, lat: number, box: HTMLElement, badge?: HTMLElement) => {
      const marker = new lib.Marker({ element: node, anchor: 'center' }).setLngLat([lon, lat]).addTo(map)
      const entry = { marker, box, badge }
      entries.push(entry)
      return entry
    }

    const first = route.points[0]
    const last = route.points.at(-1)

    if (first) {
      const node = el(s.startPin)
      node.setAttribute('aria-hidden', 'true')
      add(node, first.lon, first.lat, node)
    }

    if (last && route.points.length > 1) {
      if (distanceM(first!, last) >= 150) {
        const node = el(s.endPin)
        node.setAttribute('aria-hidden', 'true')
        add(node, last.lon, last.lat, node)
      }
    }

    for (const hit of pois) {
      const node = el(s.poiPin)
      const dot = el(hit.poi.kind === 'peak' ? s.poiDotPeak : s.poiDot)
      const label = el(s.poiLabel)
      const name = el(s.poiName)
      name.textContent = hit.poi.name
      label.append(name)

      if (hit.poi.ele !== null) {
        const ele = el(s.poiEle)
        ele.textContent = `${formatMetres(hit.poi.ele)} 公尺`
        label.append(ele)
      }

      node.append(dot, label)
      node.setAttribute('aria-hidden', 'true')

      const marker = new lib.Marker({ element: node, anchor: 'center' }).setLngLat([hit.poi.lon, hit.poi.lat]).addTo(map)
      poiEntries.push({ marker, box: label, flip: true })
    }

    for (const [index, photo] of photos.entries()) {
      const { pin, estimated } = pins[index]!
      const p = showAll && photo.gps ? photo.gps : pin
      if (!p) continue

      const button = document.createElement('button')
      button.type = 'button'
      button.className = s.photoPin ?? ''
      button.dataset.photo = photo.id
      if (estimated && !(showAll && photo.gps)) {
        button.dataset.estimated = 'true'
        button.title = '依拍攝時間推估位置'
        button.setAttribute('aria-description', button.title)
      }
      button.setAttribute('aria-label', `打開照片：${photoAlt(photo)}`)

      const ring = el(s.photoRing)
      const img = document.createElement('img')
      img.alt = ''
      img.decoding = 'async'
      // entry.load already defers hidden pins. Native lazy loading can leave decode()
      // pending forever after the marker is removed, keeping its blob URL alive.
      ring.append(img)

      const badge = el(s.pinBadge)
      badge.hidden = true

      button.append(ring, badge)
      button.addEventListener('click', (e) => {
        e.stopPropagation()
        latest.current.onOpenPhoto(photo.id)
      })

      const entry: Entry = add(button, p.lon, p.lat, ring, badge)
      // Fetch a thumbnail only when its pin survives clipping and clustering.
      entry.load = () => {
        entry.load = undefined
        void getPhotoUrl(photo.id, 'thumb').then((url) => {
          if (!url) return
          if (stale) return URL.revokeObjectURL(url)
          urls.push([url, img])
          img.src = url
        }, () => {})
      }
      photoEntries.push(entry)
    }

    entries.push(...poiEntries)

    const run = () => {
      const fixed = chrome(container.current?.parentElement)
      thin(photoEntries, fixed, container.current?.getBoundingClientRect())
      // Keep labels beside the path, particularly on narrow phones where a label can cover a whole section.
      const frame = container.current?.getBoundingClientRect()
      const blockers = [...fixed, ...shown(photoEntries)]
      if (frame && poiEntries.length) {
        const step = Math.max(1, Math.ceil(route.points.length / 160))
        for (let i = 0; i < route.points.length; i += step) {
          const p = route.points[i]!
          const xy = map.project([p.lon, p.lat])
          blockers.push(new DOMRect(frame.left + xy.x - 4, frame.top + xy.y - 4, 8, 8))
        }
      }
      thin(poiEntries, blockers, frame)
    }
    // Marker transforms and web fonts can settle after moveend, especially after a rotation.
    let frame = 0
    const schedule = () => {
      if (stale || frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        run()
      })
    }
    run()
    schedule()
    void document.fonts.ready.then(schedule)
    map.on('moveend', schedule)
    map.on('idle', schedule)

    return () => {
      stale = true
      cancelAnimationFrame(frame)
      map.off('moveend', schedule)
      map.off('idle', schedule)
      for (const e of entries) e.marker.remove()
      for (const [url, img] of urls) release(url, img)
    }
  }, [ready, route, photos, pois, pins, showAll])

  useEffect(() => {
    const current = mapRef.current
    if (!ready || !current) return

    const { map, lib } = current
    const node = el(s.scrubDot)
    const marker = new lib.Marker({ element: node, anchor: 'center' })
    let shown = false

    scrub.current = (d) => {
      const at = d === null ? null : sampleAtDistance(latest.current.route, d)

      if (!at) {
        if (shown) marker.remove()
        shown = false
        return
      }

      marker.setLngLat([at.lon, at.lat])
      if (!shown) marker.addTo(map)
      shown = true
    }

    return () => {
      scrub.current = null
      marker.remove()
    }
  }, [ready, scrub])

  useEffect(() => {
    const current = mapRef.current
    if (!ready || !current) return

    const { map } = current

    if (expanded) map.cooperativeGestures.disable()
    else map.cooperativeGestures.enable()

    const frame = requestAnimationFrame(() => {
      map.resize()
      movedByUser.current = false
      fit(map, latest.current.area, expanded)
    })

    return () => cancelAnimationFrame(frame)
  }, [ready, expanded])

  // The button that was pressed is replaced by the other one. Move the focus along with it.
  const wasExpanded = useRef(expanded)

  useEffect(() => {
    if (wasExpanded.current === expanded) return
    wasExpanded.current = expanded

    const button = expanded ? `.${s.controls} button` : `.${s.expand} button`
    container.current?.parentElement?.querySelector<HTMLElement>(button)?.focus({ preventScroll: true })
  }, [expanded])

  useEffect(() => {
    if (!expanded) return

    const before = document.body.style.overflow
    document.body.style.overflow = 'hidden'

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('dialog[open]')) onCollapse()
    }

    addEventListener('keydown', onKey)

    return () => {
      document.body.style.overflow = before
      removeEventListener('keydown', onKey)
    }
  }, [expanded, onCollapse])

  return (
    <section className={expanded ? `${s.hero} ${s.heroExpanded}` : s.hero} aria-label="路線地圖">
      <div ref={container} className={`${s.map} ${mapContainer}`} data-ready={ready && !unavailable} />

      {(!ready || unavailable) && <RoutePreview route={route} area={area} loading={!unavailable} />}
      {ready && !unavailable && (hasRemote || entire.join(',') !== hike.join(',')) && (
        <button type="button" className={s.fitPhotos} onClick={() => setShowAll(!showAll)}>
          {showAll ? '看完整路線' : '顯示全部照片位置'}
        </button>
      )}

      {expanded ? (
        <div className={s.controls}>
          <IconButton label="縮小地圖" onClick={onCollapse}>
            <CloseIcon />
          </IconButton>
        </div>
      ) : (
        <>
          <div className={s.controls}>{controls}</div>
          {ready && !unavailable && (
            <div className={s.expand}>
              <IconButton label="放大地圖" onClick={onExpand}>
                <ExpandIcon size={20} />
              </IconButton>
            </div>
          )}
        </>
      )}
    </section>
  )
}

export function MapProblem({ problem }: { problem: Problem }) {
  if (problem === 'webgl') {
    return (
      <Notice tone="info" title="這個瀏覽器無法顯示地圖">
        顯示地圖需要 WebGL，這台裝置的瀏覽器目前沒有開啟。路線的數字、照片和日記照常可以看。
      </Notice>
    )
  }

  return (
    <Notice tone="info" title="地圖沒有載入">
      地圖程式沒有下載成功，請確認網路後重新整理。
    </Notice>
  )
}
