import { nearestOnRoute, SNAP_TO_ROUTE_M } from '../../core'
import type { Photo, PhotoGps, Route } from '../../types'

export type FlightStop = Photo & {
  takenAt: number
  pin: PhotoGps | null
  unmappedReason?: string
  routeDistanceM: number
}

export function flightStops(route: Route, photos: Photo[]): FlightStop[] {
  const stops = photos.flatMap((photo): FlightStop[] => {
    if (photo.takenAt === null) return []
    const near = photo.gps && nearestOnRoute(route, photo.gps)
    const pin = near && near.offsetM <= SNAP_TO_ROUTE_M ? photo.gps : null
    return [{
      ...photo,
      takenAt: photo.takenAt,
      pin,
      unmappedReason: pin ? undefined : photo.gps ? '拍攝地點在路線外' : '缺少地點資訊',
      routeDistanceM: pin && near ? (photo.placement.source === 'none' ? near.routeDistanceM : photo.placement.routeDistanceM) : Infinity,
    }]
  }).sort((a, b) => {
    if (a.takenAt !== b.takenAt) return a.takenAt - b.takenAt
    return a.routeDistanceM - b.routeDistanceM
  })

  if (!stops.length) return stops
  // These anchors control when a card appears. They never supply a photo coordinate.
  const trackTimes = route.source === 'gpx'
    ? route.points.flatMap(p => p.time === null ? [] : [{ time: p.time, d: p.distanceM }])
    : []
  if (trackTimes.length) {
    let next = 0
    for (const stop of stops) {
      while (next < trackTimes.length - 1 && trackTimes[next]!.time < stop.takenAt) next++
      stop.routeDistanceM = interpolateDistance(stop.takenAt, trackTimes[Math.max(next - 1, 0)]!, trackTimes[next]!)
    }
    return stops
  }

  // Without a GPX clock, two photos taken in the same second may have distinct GPS stops.
  let firstPending = 0
  let previous = { time: stops[0]!.takenAt, d: 0 }
  for (let i = 0; i <= stops.length; i++) {
    const stop = stops[i]
    if (stop && !stop.pin) continue
    const next = stop
      ? { time: stop.takenAt, d: Math.max(previous.d, stop.routeDistanceM) }
      : { time: stops.at(-1)!.takenAt, d: route.totalDistanceM }
    for (let j = firstPending; j < i; j++) {
      const pending = stops[j]!
      pending.routeDistanceM = interpolateDistance(pending.takenAt, previous, next)
    }
    if (stop) stop.routeDistanceM = next.d
    firstPending = i + 1
    previous = next
  }
  return stops
}

function interpolateDistance(time: number, a: { time: number; d: number }, b: { time: number; d: number }) {
  if (time <= a.time) return a.d
  if (time >= b.time) return b.d
  return a.d + (b.d - a.d) * (time - a.time) / (b.time - a.time)
}
