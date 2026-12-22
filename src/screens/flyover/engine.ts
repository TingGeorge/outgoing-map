import type { JumpToOptions, LngLat, Map as MapLibreMap, Marker } from 'maplibre-gl'
import type { FlightStop } from './stops'
import { flightGpu } from '../../map/gpu'
import { loadMapLibre, type MapLibre } from '../../map/maplibre'
import { ROUTE_COLOR, TERRAIN_EXAGGERATION, TERRAIN_SOURCE_ID, flyoverStyle, routeLayers } from '../../map/sources'
import {
  CLEARANCE_FRACTIONS,
  advancePlayback,
  angleDelta,
  easeAngle,
  requiredCameraAltitude,
  sampleTimeline,
  recordingRatio,
  timeAtDistance,
  type Path,
  type TileEvent,
  type Timeline,
  isNetworkTileError,
  tileTrouble,
  TILE_WINDOW_MS,
} from './flight'
import s from './flyover.module.css'

const EARTH_RADIUS_M = 6_371_008.8
const RAD = Math.PI / 180

export const CHASE = { backM: 1300, heightM: 520, focusY: 0.66 }

export const INTRO_MS = 4000
export const OUTRO_MS = 3000
const JUMP_MS = 900
const RESUME_MS = 1400
const READY_TIMEOUT_MS = 25_000

export type FailReason = 'webgl' | 'network' | 'map'

export interface FlightState {
  playing: boolean
  ended: boolean
  active: number
  shown: number
}

export interface FrameInfo {
  distanceM: number
  fraction: number
  eleM: number
  time: number
  stopX: number
  stopY: number
}

export interface FlightHooks {
  ready(): void
  fail(reason: FailReason): void
  tileTrouble(on: boolean): void
  state(state: FlightState): void
  frame(info: FrameInfo): void
  insets(): { top: number; bottom: number }
}

export const SPEEDS = [1, 2, 4] as const
export type Speed = (typeof SPEEDS)[number]

export interface CaptureView {
  canvas: HTMLCanvasElement
  width: number
  height: number
  project(lon: number, lat: number): { x: number; y: number }
  hiker: [number, number]
  stops: ([number, number] | null)[]
  shown: number
  ended: boolean
  settled: boolean
  info: FrameInfo
}

export interface Flight {
  playing(): boolean
  tilesLoaded(): boolean
  setSpeed(speed: Speed): void
  restart(): void
  relayout(): void
  capture(draw: ((view: CaptureView) => boolean) | null): void
  play(): void
  pause(): void
  toggle(): void
  next(): void
  prev(): void
  seek(fraction: number): void
  destroy(): void
}

interface Pose {
  center: [number, number]
  zoom: number
  pitch: number
  bearing: number
}

interface Transition {
  from: Pose
  start: number
  ms: number
  freeze: boolean
}

const easeInOut = (k: number) => (k < 0.5 ? 4 * k * k * k : 1 - (-2 * k + 2) ** 3 / 2)

export function startFlight(
  container: HTMLElement,
  path: Path,
  timeline: Timeline,
  stops: FlightStop[],
  reducedMotion: boolean,
  hooks: FlightHooks,
): Flight {
  let lib: MapLibre | null = null
  let map: MapLibreMap | null = null
  let hiker: Marker | null = null
  let gpu: ReturnType<typeof flightGpu> | undefined
  let destroyed = false
  let raf = 0
  let repaint = 0
  let readyTimer = 0
  let retryTimer = 0
  let retried = false
  const retryable = new Set<string>()
  let isReady = false
  let tileErrors = 0
  let troubleOn = false
  const tileEvents: TileEvent[] = []
  let troubleTimer = 0
  const loadedTiles = new Set<string>()

  let t = 0
  let elapsedAtSpeed = 0
  let showSeekTarget = false
  let last = 0
  let speed: Speed = 1
  let draw: ((view: CaptureView) => boolean) | null = null
  let capturedStop = -1
  let playing = false
  let ended = false
  let mode: 'overview' | 'chase' = 'overview'
  let transition: Transition | null = null
  let snap = true
  let applyOnce = false

  let bearing = path.heading[0]!
  let cameraAlt = NaN
  let lastFraction = -1
  let lastD = -1
  let lastPaint = 0
  let overview: Pose | null = null

  const sample = { distanceM: 0, stop: -1 }
  const info: FrameInfo = { distanceM: 0, fraction: 0, eleM: NaN, time: NaN, stopX: NaN, stopY: NaN }
  const state: FlightState = { playing: false, ended: false, active: -1, shown: -1 }
  const point: [number, number] = [0, 0]
  const ground = new Float64Array(CLEARANCE_FRACTIONS.length)
  const chase: Pose = { center: [0, 0], zoom: 0, pitch: 0, bearing: 0 }
  const blended: Pose = { center: [0, 0], zoom: 0, pitch: 0, bearing: 0 }
  const jump: JumpToOptions = {}
  let fromLngLat: LngLat | null = null
  let toLngLat: LngLat | null = null

  const isBreak = new Uint8Array(path.count)
  for (const b of path.breaks) isBreak[b] = 1

  const sectionAt = (f: number) => {
    let n = 0
    while (n < path.breaks.length && path.breaks[n]! <= f) n++
    return n
  }

  let section = 0
  const sections = [0, ...path.breaks]
    .map((from, n) => ({ id: n ? `flight-${n}` : 'flight', from, to: (path.breaks[n] ?? path.count) - 1, painted: -1 }))
    .filter((sec) => sec.to > sec.from)

  const motion = (ms: number) => (reducedMotion ? 0 : ms)

  const terrainAt = (lon: number, lat: number) => {
    point[0] = lon
    point[1] = lat
    const h = map!.queryTerrainElevation(point)
    return h === null || !Number.isFinite(h) ? null : h
  }

  const emit = () => {
    const active = lastStopAtOrBefore(t)
    const shown = sample.stop
    if (state.playing === playing && state.ended === ended && state.active === active && state.shown === shown) return

    state.playing = playing
    state.ended = ended
    state.active = active
    state.shown = shown
    hooks.state({ ...state })
  }

  const lastStopAtOrBefore = (time: number) => {
    let i = -1
    while (i + 1 < timeline.stopTimes.length && timeline.stopTimes[i + 1]! <= time + 1e-6) i++
    return i
  }

  const pose = (): Pose => {
    const m = map!
    return { center: [m.getCenter().lng, m.getCenter().lat], zoom: m.getZoom(), pitch: m.getPitch(), bearing: m.getBearing() }
  }

  const blendTo = (ms: number, freeze = false) => {
    transition = ms > 0 && map ? { from: pose(), start: performance.now(), ms, freeze } : null
    applyOnce = true
  }

  // Leave the camera exactly where it is. A pending applyOnce would still jump to the target.
  const hold = () => {
    transition = null
    applyOnce = false
  }

  const frameHiker = () => {
    const h = map!.getContainer().clientHeight
    const insets = hooks.insets()
    // Reserve the same strip for the hiker below every portrait photo, without jumping at each stop.
    const width = container.clientWidth
    const portraitPhotos = stops.length > 0 && width < 720 && width <= h && !draw
    const room = Math.max(h - insets.top - insets.bottom, 0)
    const y = insets.top + (portraitPhotos ? Math.max(room / 2, room - 28) : room * CHASE.focusY)
    map!.setPadding({ top: Math.max(0, 2 * y - h), bottom: Math.max(0, h - 2 * y), left: 0, right: 0 })
  }

  const stopPoints: CaptureView['stops'] = stops.map(({ pin }) => pin ? [pin.lon, pin.lat] : null)

  const computeOverview = () => {
    const m = map!
    let w = Infinity
    let s = Infinity
    let e = -Infinity
    let n = -Infinity

    for (let i = 0; i < path.count; i++) {
      w = Math.min(w, path.lon[i]!)
      e = Math.max(e, path.lon[i]!)
      s = Math.min(s, path.lat[i]!)
      n = Math.max(n, path.lat[i]!)
    }

    for (const pin of stopPoints) {
      if (!pin) continue
      const [lon, lat] = pin
      w = Math.min(w, lon)
      e = Math.max(e, lon)
      s = Math.min(s, lat)
      n = Math.max(n, lat)
    }

    const insets = hooks.insets()
    // cameraForBounds adds its padding to the map padding already set for the hiker.
    const applied = m.getPadding()
    const padding = {
      top: Math.max(0, insets.top + 24 - (applied.top ?? 0)),
      bottom: Math.max(0, insets.bottom + 24 - (applied.bottom ?? 0)),
      left: 32,
      right: 32,
    }
    const fit = m.cameraForBounds(
      [
        [w, s],
        [e, n],
      ],
      { padding, bearing: path.heading[0]!, pitch: 45, maxZoom: 15 },
    )
    const center = fit?.center ? lib!.LngLat.convert(fit.center) : m.getCenter()

    overview = {
      center: [center.lng, center.lat],
      zoom: (fit?.zoom ?? 13) - 0.35,
      pitch: 45,
      bearing: path.heading[0]!,
    }
  }

  const computeChase = (d: number, dt: number) => {
    const f = d >= path.totalM ? path.count - 1 : d / (path.stepM || 1)
    const i = Math.min(Math.floor(f), path.count - 2)
    const k = f === path.count - 1 ? 1 : isBreak[i + 1] ? 0 : f - i

    const sectionNow = sectionAt(i + k)
    if (sectionNow !== section) snap = true
    section = sectionNow

    const lon = path.lon[i]! + (path.lon[i + 1]! - path.lon[i]!) * k
    const lat = path.lat[i]! + (path.lat[i + 1]! - path.lat[i]!) * k
    const routeEle = path.ele[i]! + (path.ele[i + 1]! - path.ele[i]!) * k
    const time = path.time[i]! + (path.time[i + 1]! - path.time[i]!) * k
    const heading = path.heading[i]! + angleDelta(path.heading[i]!, path.heading[i + 1]!) * k

    bearing = snap ? heading : easeAngle(bearing, heading, dt)

    const photo = stops[sample.stop]
    const fallback = Number.isNaN(routeEle) ? 0 : routeEle * TERRAIN_EXAGGERATION
    const terrain = terrainAt(lon, lat)
    const targetAlt = terrain ?? fallback

    const b = bearing * RAD
    const camLat = lat - ((CHASE.backM * Math.cos(b)) / EARTH_RADIUS_M) / RAD
    const camLon = lon - ((CHASE.backM * Math.sin(b)) / (EARTH_RADIUS_M * Math.cos(lat * RAD))) / RAD

    const groundAtCamera = terrainAt(camLon, camLat) ?? targetAlt
    for (let j = 0; j < CLEARANCE_FRACTIONS.length; j++) {
      const q = CLEARANCE_FRACTIONS[j]!
      ground[j] = terrainAt(camLon + (lon - camLon) * q, camLat + (lat - camLat) * q) ?? targetAlt
    }

    const need = Math.max(targetAlt + CHASE.heightM, requiredCameraAltitude(targetAlt, groundAtCamera, ground))

    if (snap || Number.isNaN(cameraAlt)) cameraAlt = need
    else cameraAlt += (need - cameraAlt) * (1 - Math.exp(-dt / (need > cameraAlt ? 0.35 : 2.5)))
    cameraAlt = Math.max(cameraAlt, groundAtCamera + 40)
    snap = false

    fromLngLat!.lng = camLon
    fromLngLat!.lat = camLat
    toLngLat!.lng = lon
    toLngLat!.lat = lat

    const o = map!.calculateCameraOptionsFromTo(fromLngLat!, cameraAlt, toLngLat!, targetAlt)
    const center = o.center as LngLat

    chase.center[0] = center.lng
    chase.center[1] = center.lat
    chase.zoom = o.zoom!
    chase.pitch = o.pitch!
    chase.bearing = o.bearing!

    info.eleM = photo ? (photo.pin?.ele ?? photo.gps?.ele ?? NaN) : Number.isNaN(routeEle) && terrain !== null ? terrain / TERRAIN_EXAGGERATION : routeEle
    info.time = time
    point[0] = lon
    point[1] = lat
    hiker!.setLngLat(point)
  }

  const readPlaybackClock = (now: number) => {
    const start = transition?.freeze ? Math.max(last, transition.start + transition.ms) : last
    if (playing) elapsedAtSpeed += Math.max(0, now - start) * speed / 1000
    last = Math.max(last, now)
  }

  const frame = (now: number) => {
    raf = requestAnimationFrame(frame)
    const m = map
    if (!m || !isReady) return

    // Manual navigation and recording have their own timing. Only pace normal flight.
    const relayout = applyOnce && !transition
    if (playing && !draw && !showSeekTarget && !relayout && gpu?.busy()) return

    const dt = Math.min(Math.max(0, now - last), 100) / 1000
    readPlaybackClock(now)
    if (!showSeekTarget && elapsedAtSpeed > 0) {
      const next = advancePlayback(timeline, t, elapsedAtSpeed)
      const pending = draw && sample.stop >= 0 && sample.stop !== capturedStop
      // Keep rendering the current stop until the recorder has painted its photo.
      if (!pending || next < timeline.stopTimes[sample.stop]! + timeline.holdS) t = next
    }
    elapsedAtSpeed = 0
    showSeekTarget = false

    if (playing && t >= timeline.duration) {
      t = timeline.duration
      playing = false
      ended = true
      mode = 'overview'
      blendTo(motion(OUTRO_MS))
    }

    sampleTimeline(timeline, t, sample)
    const d = sample.distanceM
    const moving = playing || transition !== null || applyOnce

    if (moving || snap || d !== lastD) computeChase(d, dt)
    lastD = d

    const target = mode === 'chase' ? chase : overview!
    let out = target

    if (transition) {
      const k = Math.min((now - transition.start) / transition.ms, 1)
      const e = easeInOut(k)
      const from = transition.from

      blended.center[0] = from.center[0] + (target.center[0] - from.center[0]) * e
      blended.center[1] = from.center[1] + (target.center[1] - from.center[1]) * e
      blended.zoom = from.zoom + (target.zoom - from.zoom) * e
      blended.pitch = from.pitch + (target.pitch - from.pitch) * e
      blended.bearing = from.bearing + angleDelta(from.bearing, target.bearing) * e
      out = blended

      if (k >= 1) transition = null
    }

    if (moving) {
      jump.center = out.center
      jump.zoom = out.zoom
      jump.pitch = out.pitch
      jump.bearing = out.bearing
      m.jumpTo(jump)
      applyOnce = !!transition
    }

    const fraction = path.totalM > 0 ? d / path.totalM : 0
    if ((Math.abs(fraction - lastFraction) > 0.0002 || (fraction >= 1 && lastFraction < 1)) && (!playing || now - lastPaint >= 100)) {
      lastFraction = fraction
      lastPaint = now
      for (const sec of sections) {
        const p = Math.min(Math.max((d / (path.stepM || 1) - sec.from) / (sec.to - sec.from), 0.00001), 0.99999)
        if (p === sec.painted) continue

        sec.painted = p
        m.setPaintProperty(`${sec.id}-done-casing`, 'line-gradient', ['step', ['line-progress'], '#FFFFFF', p, 'rgba(255,255,255,0)'])
        m.setPaintProperty(`${sec.id}-done-line`, 'line-gradient', ['step', ['line-progress'], ROUTE_COLOR, p, 'rgba(184,74,34,0)'])
      }
    }

    info.distanceM = d
    info.fraction = fraction
    info.stopX = NaN
    info.stopY = NaN

    const pin = stopPoints[sample.stop]
    if (pin) {
      const at = m.project(pin)
      info.stopX = at.x
      info.stopY = at.y
    }

    emit()
    hooks.frame(info)
    if (draw) m.triggerRepaint()
  }

  const goTo = (time: number, ms: number) => {
    last = performance.now()
    elapsedAtSpeed = 0
    showSeekTarget = true
    t = Math.min(Math.max(time, 0), timeline.duration)
    if (ended && t < timeline.duration) ended = false
    mode = 'chase'
    snap = true
    blendTo(ms)
  }

  const capturePoint: [number, number] = [0, 0]
  const view: CaptureView = {
    canvas: null as unknown as HTMLCanvasElement,
    width: 0,
    height: 0,
    project: (lon, lat) => {
      capturePoint[0] = lon
      capturePoint[1] = lat
      return map!.project(capturePoint)
    },
    hiker: [0, 0],
    stops: stopPoints,
    shown: -1,
    ended: false,
    settled: false,
    info,
  }

  const onRender = () => {
    if (!map || !hiker) return
    if (!draw) {
      gpu?.submitted()
      return
    }
    if (!isReady) return

    const c = map.getContainer()
    const at = hiker.getLngLat()
    view.canvas = map.getCanvas()
    view.width = c.clientWidth
    view.height = c.clientHeight
    view.hiker[0] = at.lng
    view.hiker[1] = at.lat
    view.shown = sample.stop
    view.ended = ended
    view.settled = ended && transition === null
    if (draw(view)) capturedStop = view.shown
  }

  // Resize immediately when the viewport turns. MapLibre's deferred resize can leave the
  // hiker and the camera at the previous orientation while terrain frames are expensive.
  const resize = () => {
    if (!map) return
    const canvas = map.getCanvas()
    if (canvas.clientWidth !== container.clientWidth || canvas.clientHeight !== container.clientHeight) map.resize()
  }
  const sizeObserver = new ResizeObserver(resize)
  const screenRatio = Math.min(window.devicePixelRatio || 1, 2)
  const flight: Flight = {
    playing: () => playing,

    tilesLoaded: () => map?.areTilesLoaded() ?? false,

    setSpeed(next) {
      readPlaybackClock(performance.now())
      speed = next
    },

    restart() {
      if (!map || !isReady) return
      playing = false
      ended = false
      elapsedAtSpeed = 0
      showSeekTarget = true
      t = 0
      mode = 'overview'
      transition = null
      snap = true
      applyOnce = true
    },

    relayout() {
      if (!map || !hiker) return
      frameHiker()
      computeOverview()
      applyOnce = true
    },

    capture(next) {
      capturedStop = -1
      draw = next
      if (!map) return
      // Render extra map detail for recording, then restore the interactive resolution.
      const ratio = next ? recordingRatio(container.clientWidth, container.clientHeight) : screenRatio
      if (ratio !== map.getPixelRatio()) map.setPixelRatio(ratio)
      if (next) {
        frameHiker()
        map.triggerRepaint()
      }
    },

    play() {
      if (!map || !isReady || playing) return

      last = performance.now()
      if (ended || t >= timeline.duration) {
        elapsedAtSpeed = 0
        showSeekTarget = true
        t = 0
        ended = false
        mode = 'chase'
        snap = true
        playing = true
        blendTo(motion(INTRO_MS), true)
        return
      }

      const intro = mode === 'overview'
      mode = 'chase'
      playing = true
      if (intro) snap = true
      blendTo(motion(intro ? INTRO_MS : RESUME_MS), intro)
    },

    pause() {
      readPlaybackClock(performance.now())
      playing = false
      if (transition?.freeze) hold()
    },

    toggle() {
      if (playing) flight.pause()
      else flight.play()
    },

    next() {
      const i = lastStopAtOrBefore(t) + 1
      if (i < timeline.stopTimes.length) goTo(timeline.stopTimes[i]!, motion(JUMP_MS))
    },

    prev() {
      const active = lastStopAtOrBefore(t)
      const i = sample.stop >= 0 || (active >= 0 && t - timeline.stopTimes[active]! < 0.5) ? active - 1 : active
      goTo(i >= 0 ? timeline.stopTimes[i]! : 0, motion(JUMP_MS))
    },

    seek(fraction) {
      if (fraction >= 1) {
        goTo(timeline.duration, 0)
        ended = true
        playing = false
        mode = 'overview'
      } else goTo(timeAtDistance(timeline, Math.max(fraction, 0) * path.totalM), 0)
    },

    destroy() {
      destroyed = true
      removeEventListener('resize', resize)
      sizeObserver.disconnect()
      cancelAnimationFrame(raf)
      cancelAnimationFrame(repaint)
      clearTimeout(readyTimer)
      clearTimeout(retryTimer)
      clearInterval(troubleTimer)
      const old = map
      map = null
      if (!old) return
      old.off('render', onRender)
      if (!gpu || !isReady) old.remove()
      else gpu.dispose(() => old.remove())
    },
  }

  const judgeTrouble = () => {
    const now = performance.now()
    while (tileEvents.length && now - tileEvents[0]!.at > TILE_WINDOW_MS) tileEvents.shift()

    const on = isReady && (!navigator.onLine || tileTrouble(tileEvents, now))
    if (on === troubleOn) return

    troubleOn = on
    hooks.tileTrouble(on)
  }

  const markReady = () => {
    if (isReady || destroyed || !map) return
    clearTimeout(retryTimer)
    if (!hiker || !loadedTiles.has('photo') || !loadedTiles.has(TERRAIN_SOURCE_ID)) {
      clearTimeout(readyTimer)
      return hooks.fail('network')
    }

    isReady = true
    clearTimeout(readyTimer)
    hooks.ready()
    troubleTimer = window.setInterval(judgeTrouble, 2000)
    judgeTrouble()
    if (!reducedMotion) flight.play()
    else if (timeline.stopTimes[0] === 0) goTo(0, 0)
  }

  const boot = async () => {
    try {
      lib = await loadMapLibre()
    } catch {
      return hooks.fail(navigator.onLine ? 'map' : 'network')
    }
    if (destroyed) return

    const mgl = lib

    // Loading terrain tiles requests redraws independently of the playback loop.
    class FlightMap extends mgl.Map {
      override triggerRepaint() {
        if (destroyed) return
        if (!draw && gpu?.busy()) {
          if (!repaint) repaint = requestAnimationFrame(() => {
            repaint = 0
            this.triggerRepaint()
          })
          return
        }
        super.triggerRepaint()
      }
    }

    try {
      map = new FlightMap({
        container,
        style: flyoverStyle(),
        attributionControl: false,
        locale: { 'Map.Title': '立體地圖' },
        trackResize: false,
        pixelRatio: screenRatio,
        maxPitch: 72,
        minZoom: 8,
        maxZoom: 17.5,
        renderWorldCopies: false,
        fadeDuration: 0,
        center: [path.lon[0]!, path.lat[0]!],
        zoom: 13,
      })
    } catch {
      return hooks.fail('webgl')
    }

    const m = map
    gpu = flightGpu(m.getCanvas().getContext('webgl2'))
    readyTimer = window.setTimeout(markReady, READY_TIMEOUT_MS)
    fromLngLat = new mgl.LngLat(0, 0)
    toLngLat = new mgl.LngLat(0, 0)

    m.on('error', (e) => {
      if (destroyed) return
      const fromTiles = 'sourceId' in e
      if (!fromTiles) {
        if (!isReady) hooks.fail('map')
        return
      }

      tileErrors++
      if (!isReady && !navigator.onLine) {
        clearTimeout(readyTimer)
        hooks.fail('network')
        return
      }

      if (isNetworkTileError(e.error)) {
        tileEvents.push({ at: performance.now(), ok: false })
        const limited = (e.error as { status?: number } | undefined)?.status === 429
        if (!isReady && !limited && (e.sourceId === 'photo' || e.sourceId === TERRAIN_SOURCE_ID)) retryable.add(e.sourceId)
      }
      judgeTrouble()
    })

    m.on('sourcedata', (e) => {
      if (destroyed) return
      if (e.tile?.state !== 'loaded') return

      loadedTiles.add(e.sourceId)
      tileEvents.push({ at: performance.now(), ok: true })
    })

    m.on('webglcontextlost', () => { if (!destroyed) hooks.fail('map') })
    m.on('render', onRender)

    const letUserMove = () => {
      if (!isReady) return
      playing = false
      hold()
    }

    m.on('movestart', (e) => {
      if (e.originalEvent) letUserMove()
    })

    // The camera moves on every frame during playback, so the wheel often gets no movestart of its own.
    m.on('wheel', letUserMove)

    addEventListener('resize', resize)
    sizeObserver.observe(container)
    m.on('resize', () => flight.relayout())

    m.once('style.load', () => {
      if (destroyed) return

      for (const sec of sections) {
        const coordinates = Array.from({ length: sec.to - sec.from + 1 }, (_, i) => [path.lon[sec.from + i]!, path.lat[sec.from + i]!])
        m.addSource(sec.id, { type: 'geojson', data: { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates } }, lineMetrics: true })
        m.addLayer({ id: `${sec.id}-all-casing`, type: 'line', source: sec.id, layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#FFFFFF', 'line-opacity': 0.45, 'line-width': 6 } })
        m.addLayer({ id: `${sec.id}-all-line`, type: 'line', source: sec.id, layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': ROUTE_COLOR, 'line-opacity': 0.45, 'line-width': 3 } })
      }

      for (const sec of sections) {
        for (const layer of routeLayers(`${sec.id}-done`)) {
          if (layer.type !== 'line') continue
          const { 'line-color': _color, ...paint } = layer.paint ?? {}
          m.addLayer({ ...layer, source: sec.id, paint: { ...paint, 'line-gradient': ['step', ['line-progress'], ROUTE_COLOR, 0.00001, 'rgba(0,0,0,0)'] } })
        }
      }

      for (const at of stopPoints) {
        if (!at) continue
        const el = document.createElement('div')
        el.className = s.stop!
        new mgl.Marker({ element: el, opacityWhenCovered: '0.4' }).setLngLat(at).addTo(m)
      }

      const me = document.createElement('div')
      me.className = s.hiker!
      hiker = new mgl.Marker({ element: me, opacityWhenCovered: '1', subpixelPositioning: true }).setLngLat([path.lon[0]!, path.lat[0]!]).addTo(m)

      frameHiker()
      computeOverview()
      m.jumpTo({ center: overview!.center, zoom: overview!.zoom, pitch: overview!.pitch, bearing: overview!.bearing })

      m.on('idle', () => {
        if (isReady || destroyed || retryTimer) return
        if (loadedTiles.has('photo') && loadedTiles.has(TERRAIN_SOURCE_ID)) return markReady()
        if (!tileErrors) return

        // A burst of failed requests can leave an entire source empty on the
        // first idle event. Retry only that source, within the original deadline.
        const missing = [...retryable].filter(id => !loadedTiles.has(id))
        if (retried || !navigator.onLine || !missing.length) return markReady()
        retried = true
        retryTimer = window.setTimeout(() => {
          retryTimer = 0
          if (destroyed || isReady) return
          if (!navigator.onLine) return markReady()
          for (const id of missing) {
            if (!loadedTiles.has(id)) m.refreshTiles(id)
          }
          m.triggerRepaint()
        }, 800)
      })

      last = performance.now()
      raf = requestAnimationFrame(frame)
    })
  }

  void boot()
  return flight
}
