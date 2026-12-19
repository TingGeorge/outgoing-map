import { segmentBlocks, squaredDistanceToBlock } from './route-blocks'
import { PHOTO_TIME_TOLERANCE_MS } from '../types'
import type {
  ElevationProfile,
  ElevationSample,
  EpochMs,
  LatLon,
  NearestOnRoute,
  Photo,
  Route,
  RoutePoint,
  RouteSample,
  RouteSource,
  TrackPoint,
  TripStats,
} from '../types'

const EARTH_RADIUS_M = 6_371_008.8

export const ELEVATION_HYSTERESIS_M = 5

export const GAP_MIN_M = 1000

export const GAP_MIN_SPEED_KMH = 12

export const GAP_RUN_SPEED_KMH = 25

const RAD = Math.PI / 180

export function distanceM(a: LatLon, b: LatLon): number {
  const dLat = (b.lat - a.lat) * RAD
  const dLon = (b.lon - a.lon) * RAD
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.sin(dLon / 2) ** 2

  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)))
}

export function isRouteGap(a: TrackPoint, b: TrackPoint, meters?: number): boolean {
  if ((a.segment ?? 0) !== (b.segment ?? 0) || ('breakBefore' in b && b.breakBefore)) return true
  if ('distanceM' in a && 'distanceM' in b) return a.distanceM === b.distanceM && (a.lat !== b.lat || a.lon !== b.lon)

  meters ??= distanceM(a, b)
  return meters >= GAP_MIN_M && isFast(a, b, meters)
}

function isFast(a: TrackPoint, b: TrackPoint, meters: number, kmh = GAP_MIN_SPEED_KMH): boolean {
  if (a.time === null || b.time === null) return false

  const hours = (b.time - a.time) / 3_600_000
  return hours <= 0 ? meters > 0 : meters / 1000 / hours > kmh
}

function fastRuns(track: TrackPoint[]): [number, number][] {
  const continuous = (i: number) => i > 0 && (track[i - 1]!.segment ?? 0) === (track[i]!.segment ?? 0)
  const meters = track.map((p, i) => (continuous(i) ? distanceM(track[i - 1]!, p) : 0))
  const ms = track.map((p, i) => (continuous(i) && p.time !== null && track[i - 1]!.time !== null ? Math.max(0, p.time - track[i - 1]!.time!) : 0))

  const jump = meters.map((m, i) => i > 0 && m >= GAP_MIN_M && isFast(track[i - 1]!, track[i]!, m))
  const sustained = spans(meters.map((m, i) => i > 0 && isFast(track[i - 1]!, track[i]!, m, GAP_RUN_SPEED_KMH)))
    .filter(([s, e]) => sum(meters, s, e) >= GAP_MIN_M)

  const cut = [...jump]
  const runMs = sustained.reduce((total, [s, e]) => total + sum(ms, s, e), 0)

  if (runMs <= sum(ms, 0, track.length - 1) / 2) {
    for (const [s, e] of sustained) cut.fill(true, s + 1, e + 1)
  }

  return spans(cut)
}

function spans(segment: boolean[]): [number, number][] {
  const out: [number, number][] = []

  for (let i = 1; i < segment.length; i++) {
    if (!segment[i]) continue
    if (segment[i - 1] && out.length > 0) out.at(-1)![1] = i
    else out.push([i - 1, i])
  }

  return out
}

function sum(meters: number[], start: number, end: number): number {
  let total = 0
  for (let i = start + 1; i <= end; i++) total += meters[i]!
  return total
}

export function buildRoute(track: TrackPoint[] | null, photos: Photo[]): Route {
  if (track && track.length > 0) {
    const route = toRoute('gpx', inTimeOrder(track))
    const shot = photos.flatMap((p) => (p.takenAt === null ? [] : [p.takenAt]))

    if (trackTimeTrusted(route, shot)) {
      return route
    }

    // Preserve the reason the clock was discarded without using it for placement or duration.
    const untimed = toRoute('gpx', track.map(p => ({ ...p, time: null })))
    return { ...untimed, gpxTimeMismatch: true }
  }

  const points = photos
    .filter((p) => p.gps && p.takenAt !== null)
    .sort((a, b) => a.takenAt! - b.takenAt!)
    .map((p) => ({ lat: p.gps!.lat, lon: p.gps!.lon, ele: p.gps!.ele, time: p.takenAt }))

  return toRoute('photos', points)
}

export function trackTimeTrusted(route: Route, photoTimes: EpochMs[]): boolean {
  if (route.startAt === null || route.endAt === null || photoTimes.length === 0) return true
  const from = route.startAt - PHOTO_TIME_TOLERANCE_MS
  const until = route.endAt + PHOTO_TIME_TOLERANCE_MS
  return photoTimes.some((t) => t >= from && t <= until)
}

function toRoute(source: RouteSource, track: TrackPoint[]): Route {
  const runs = fastRuns(track)
  const kept: TrackPoint[] = []
  const gapAt = new Set<number>()
  let r = 0

  for (const [i, p] of track.entries()) {
    const run = runs[r]
    if (run && i > run[0] && i < run[1]) continue

    if (run && i === run[1]) {
      gapAt.add(kept.length)
      r++
    }

    kept.push(p)
  }

  // Infer missing fixes only in densely logged GPX. Sparse waypoints and photo routes
  // routinely span hours between adjacent points, so elapsed time alone isn't enough.
  if (source === 'gpx' && kept.length > 30) {
    let frequent = 0
    const outages: number[] = []
    for (let i = 1; i < kept.length; i++) {
      const a = kept[i - 1]!.time
      const b = kept[i]!.time
      if (a === null || b === null) continue
      if (b > a && b - a <= 60_000) frequent++
      if (b - a >= 30 * 60_000) outages.push(i)
    }
    if (frequent >= (kept.length - 1) * 0.8) {
      for (const i of outages) gapAt.add(i)
    }
  }

  let total = 0

  const points: RoutePoint[] = kept.map((p, i) => {
    if (gapAt.has(i)) return { ...p, breakBefore: true, distanceM: total }
    if (i > 0 && (kept[i - 1]!.segment ?? 0) === (p.segment ?? 0)) total += distanceM(kept[i - 1]!, p)
    return { ...p, distanceM: total }
  })

  const times = points.filter((p) => p.time !== null)

  return {
    source,
    points,
    totalDistanceM: total,
    startAt: times[0]?.time ?? null,
    endAt: times.at(-1)?.time ?? null,
  }
}

function inTimeOrder(track: TrackPoint[]): TrackPoint[] {
  if (track.every((p) => p.time !== null)) {
    const groups = new Map<number, TrackPoint[]>()
    for (const p of track) {
      const id = p.segment ?? 0
      if (!groups.has(id)) groups.set(id, [])
      groups.get(id)!.push(p)
    }
    const segments = Array.from(groups.values(), (points) => points.sort((a, b) => a.time! - b.time!))
    if (segments.length === 1) return segments[0]!
    segments.sort((a, b) => a[0]!.time! - b[0]!.time!)
    return monotonicTimes(segments.flat())
  }
  return monotonicTimes(track)
}

function monotonicTimes(track: TrackPoint[]): TrackPoint[] {
  const timed = track.flatMap((p, i) => (p.time === null ? [] : [i]))
  const time = (j: number) => track[timed[j]!]!.time!

  const tails: number[] = []
  const previous: number[] = []

  for (let j = 0; j < timed.length; j++) {
    const k = lowerBound(tails.length, (m) => time(tails[m]!) > time(j))
    previous[j] = k > 0 ? tails[k - 1]! : -1
    tails[k] = j
  }

  if (tails.length === timed.length) return track

  const keep = new Set<number>()
  for (let j = tails.at(-1) ?? -1; j >= 0; j = previous[j]!) keep.add(timed[j]!)

  return track.map((p, i) => (p.time === null || keep.has(i) ? p : { ...p, time: null }))
}

export function routeStats(route: Route): TripStats {
  let ascentM = 0
  let descentM = 0
  let maxEleM: number | null = null
  let minEleM: number | null = null
  let reference: number | null = null
  let direction = 0

  for (const [i, { ele }] of route.points.entries()) {
    if (i > 0 && isRouteGap(route.points[i - 1]!, route.points[i]!)) {
      reference = null
      direction = 0
    }

    if (ele === null) continue

    maxEleM = Math.max(maxEleM ?? ele, ele)
    minEleM = Math.min(minEleM ?? ele, ele)

    if (reference === null) {
      reference = ele
      continue
    }

    const change = ele - reference

    if (change >= ELEVATION_HYSTERESIS_M || (direction > 0 && change > 0)) {
      ascentM += change
      reference = ele
      direction = 1
    } else if (change <= -ELEVATION_HYSTERESIS_M || (direction < 0 && change < 0)) {
      descentM -= change
      reference = ele
      direction = -1
    }
  }

  return {
    distanceM: route.totalDistanceM,
    ascentM,
    descentM,
    durationMs: route.startAt !== null && route.endAt !== null ? route.endAt - route.startAt : null,
    maxEleM,
    minEleM,
  }
}

export function sampleAtDistance(route: Route, distanceM: number): RouteSample | null {
  const points = route.points
  if (points.length === 0) return null

  const target = Math.min(Math.max(distanceM, 0), route.totalDistanceM)
  // Stops and gaps can give several vertices the final mileage. Finish on the actual last fix.
  if (target === route.totalDistanceM && target > 0) {
    const last = points.at(-1)!
    return { ...between(last, last, 0), time: route.endAt, distanceM: target }
  }
  const i = Math.min(Math.max(lowerBound(points.length, (k) => points[k]!.distanceM >= target), 1), points.length - 1)
  const a = points[Math.max(i - 1, 0)]!
  const b = points[i]!
  const segment = b.distanceM - a.distanceM
  const k = segment > 0 ? (target - a.distanceM) / segment : 0

  return { ...between(a, b, k), time: timeAtDistance(route, target), distanceM: target }
}

function between(a: RoutePoint, b: RoutePoint, k: number) {
  return {
    lat: lerp(a.lat, b.lat, k),
    lon: lerp(a.lon, b.lon, k),
    ele: a.ele !== null && b.ele !== null ? lerp(a.ele, b.ele, k) : (a.ele ?? b.ele),
  }
}

function timeAtDistance(route: Route, distanceM: number): EpochMs | null {
  const timed = timedIndices(route)
  const at = (k: number) => route.points[timed[k]!]!
  if (timed.length === 0) return null

  const j = lowerBound(timed.length, (k) => at(k).distanceM >= distanceM)
  if (j === 0) return at(0).time
  if (j === timed.length) return at(j - 1).time

  const a = at(j - 1)
  const b = at(j)
  const segment = b.distanceM - a.distanceM

  return Math.round(lerp(a.time!, b.time!, segment > 0 ? (distanceM - a.distanceM) / segment : 0))
}

export function sampleAtTime(route: Route, time: EpochMs): RouteSample | null {
  const timed = timedIndices(route)
  const at = (k: number) => route.points[timed[k]!]!
  if (timed.length === 0) return null

  const start = at(0).time!
  const end = at(timed.length - 1).time!
  if (time < start - PHOTO_TIME_TOLERANCE_MS || time > end + PHOTO_TIME_TOLERANCE_MS) return null

  const t = Math.min(Math.max(time, start), end)
  const j = lowerBound(timed.length, (k) => at(k).time! >= t)
  const b = at(j)

  if (j === 0 || t === b.time) return { ...between(b, b, 0), time: t, distanceM: b.distanceM }
  for (let i = timed[j - 1]! + 1; i <= timed[j]!; i++) {
    if (isRouteGap(route.points[i - 1]!, route.points[i]!)) return null
  }

  const a = at(j - 1)
  const span = b.time! - a.time!
  const k = span > 0 ? (t - a.time!) / span : 0
  const distance = lerp(a.distanceM, b.distanceM, k)

  if (timed[j] === timed[j - 1]! + 1) return { ...between(a, b, k), time: t, distanceM: distance }

  return { ...sampleAtDistance(route, distance)!, time: t }
}

export function nearestOnRoute(route: Route, point: LatLon): NearestOnRoute | null {
  const points = route.points
  if (points.length === 0) return null
  if (points.length === 1) return { routeDistanceM: points[0]!.distanceM, offsetM: distanceM(point, points[0]!), point: points[0]! }

  const kx = Math.cos(point.lat * RAD)
  const x = (p: LatLon) => (p.lon - point.lon) * kx
  const y = (p: LatLon) => p.lat - point.lat

  let best = { d2: Infinity, i: 1, t: 0 }

  const blocks = segmentBlocks(points)
  // A real vertex gives a safe initial search radius, even on a recording gap.
  let radius2 = Infinity
  for (const block of blocks) {
    const vertex = points[block.first - 1]!
    radius2 = Math.min(radius2, x(vertex) ** 2 + y(vertex) ** 2)
  }

  for (const block of blocks) {
    if (squaredDistanceToBlock(block, point, kx) > Math.min(radius2, best.d2)) continue
    for (let i = block.first; i <= block.last; i++) {
      const ax = x(points[i - 1]!)
      const ay = y(points[i - 1]!)
      const dx = x(points[i]!) - ax
      const dy = y(points[i]!) - ay
      const len2 = dx * dx + dy * dy
      let t = len2 > 0 ? Math.min(Math.max(-(ax * dx + ay * dy) / len2, 0), 1) : 0
      if (points[i - 1]!.distanceM === points[i]!.distanceM) t = t < 0.5 ? 0 : 1
      const d2 = (ax + t * dx) ** 2 + (ay + t * dy) ** 2

      if (d2 < best.d2) best = { d2, i, t }
    }
  }

  const a = points[best.i - 1]!
  const b = points[best.i]!
  const nearest = best.t === 0 ? a : best.t === 1 ? b : {
    ...between(a, b, best.t),
    time: a.time !== null && b.time !== null ? Math.round(lerp(a.time, b.time, best.t)) : null,
  }

  return {
    routeDistanceM: lerp(a.distanceM, b.distanceM, best.t),
    offsetM: distanceM(point, nearest),
    point: nearest,
  }
}

interface MeasuredSection {
  endM: number
  points: ElevationSample[]
}

const heightsCache = new WeakMap<Route, MeasuredSection[]>()

function measuredSections(route: Route): MeasuredSection[] {
  const cached = heightsCache.get(route)
  if (cached) return cached

  const sections: MeasuredSection[] = []
  let section: MeasuredSection | undefined
  for (const [i, p] of route.points.entries()) {
    if (!section || isRouteGap(route.points[i - 1]!, p)) {
      section = { endM: p.distanceM, points: [] }
      sections.push(section)
    }
    section.endM = p.distanceM
    if (p.ele !== null) section.points.push({ distanceM: p.distanceM, ele: p.ele })
  }

  heightsCache.set(route, sections)
  return sections
}

export function profileElevationAt(route: Route, distanceM: number): number | null {
  const sections = measuredSections(route)
  const section = distanceM === route.totalDistanceM && distanceM > 0
    ? sections.at(-1)
    : sections[lowerBound(sections.length, i => sections[i]!.endM >= distanceM)]
  if (!section) return null

  const points = section.points
  if (distanceM === route.totalDistanceM && points.at(-1)?.distanceM === distanceM) return points.at(-1)!.ele
  const i = lowerBound(points.length, k => points[k]!.distanceM >= distanceM)
  const b = points[i]
  if (b?.distanceM === distanceM) return b.ele
  const a = points[i - 1]
  if (!a || !b) return null
  return lerp(a.ele, b.ele, (distanceM - a.distanceM) / (b.distanceM - a.distanceM))
}

export function elevationProfile(route: Route, samples = 200): ElevationProfile | null {
  const sections = measuredSections(route)
  let summit: ElevationSample | undefined
  let minEleM = Infinity
  for (const { points } of sections) {
    for (const point of points) {
      minEleM = Math.min(minEleM, point.ele)
      if (!summit || point.ele > summit.ele) summit = point
    }
  }
  if (!summit) return null
  const out: ElevationSample[] = []
  for (const { points: section } of sections) {
    if (!section.length) continue
    const start = section[0]!.distanceM
    const length = section.at(-1)!.distanceM - start
    const count = Math.max(2, Math.floor(samples * (route.totalDistanceM ? length / route.totalDistanceM : 1)))
    const from = out.length
    if (section.length <= count) {
      for (const p of section) out.push(p)
    } else {
      // The regular grid can miss a narrow summit and make a different hill look tallest.
      let peak = section.includes(summit) ? summit : undefined
      let j = 0
      for (let i = 0; i < count; i++) {
        const d = i === count - 1 ? section.at(-1)!.distanceM : start + length * i / (count - 1)
        if (peak && peak.distanceM <= d) {
          const onGrid = peak.distanceM === d
          out.push(peak)
          peak = undefined
          if (onGrid) continue
        }
        while (j < section.length - 2 && section[j + 1]!.distanceM < d) j++
        const a = section[j]!
        const b = section[j + 1]!
        const k = b.distanceM > a.distanceM ? (d - a.distanceM) / (b.distanceM - a.distanceM) : 0
        out.push({ distanceM: d, ele: lerp(a.ele, b.ele, k) })
      }
    }
    if (from > 0) out[from] = { ...out[from]!, breakBefore: true }
  }
  return { samples: out, totalDistanceM: route.totalDistanceM, minEleM, maxEleM: summit.ele }
}

const timedCache = new WeakMap<Route, number[]>()

function timedIndices(route: Route): number[] {
  let timed = timedCache.get(route)

  if (!timed) {
    timed = route.points.flatMap((p, i) => (p.time === null ? [] : [i]))
    timedCache.set(route, timed)
  }

  return timed
}

function lowerBound(length: number, isAtOrAfter: (i: number) => boolean): number {
  let lo = 0
  let hi = length

  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (isAtOrAfter(mid)) hi = mid
    else lo = mid + 1
  }

  return lo
}

function lerp(a: number, b: number, k: number): number {
  return a + (b - a) * k
}
