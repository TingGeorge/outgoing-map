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
      ...photo, takenAt: photo.takenAt, pin,
      unmappedReason: pin ? undefined : photo.gps ? '拍攝地點在路線外' : '缺少地點資訊',
      routeDistanceM: pin && near ? (photo.placement.source === 'none' ? near.routeDistanceM : photo.placement.routeDistanceM) : NaN,
    }]
  }).sort((a, b) => a.takenAt - b.takenAt)

  if (!stops.length) return stops
  // These anchors control when a card appears. They never supply a photo coordinate.
  const anchors = route.points.flatMap(p => p.time === null ? [] : [{ time: p.time, d: p.distanceM }])
  if (!anchors.length) {
    for (const stop of stops) {
      if (Number.isFinite(stop.routeDistanceM)) {
        anchors.push({ time: stop.takenAt, d: Math.max(anchors.at(-1)?.d ?? 0, stop.routeDistanceM) })
      }
    }
    if (!anchors.length || stops[0]!.takenAt < anchors[0]!.time) {
      anchors.unshift({ time: stops[0]!.takenAt, d: 0 })
    }
    if (stops.at(-1)!.takenAt > anchors.at(-1)!.time) {
      anchors.push({ time: stops.at(-1)!.takenAt, d: route.totalDistanceM })
    }
  }

  let next = 0
  for (const stop of stops) {
    while (next < anchors.length - 1 && anchors[next]!.time < stop.takenAt) next++
    const a = anchors[Math.max(next - 1, 0)]!
    const b = anchors[next]!
    const fraction = b.time === a.time ? 0 : Math.min(1, Math.max(0, (stop.takenAt - a.time) / (b.time - a.time)))
    stop.routeDistanceM = a.d + (b.d - a.d) * fraction
  }
  return stops
}
