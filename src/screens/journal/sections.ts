import { formatKm, formatMetres } from '../../ui/format'
import { isRouteGap, photoPin, SNAP_TO_ROUTE_M } from '../../core'
import type { Photo, Route, RoutePoint } from '../../types'

export function routeSections(route: Route): RoutePoint[][] {
  const sections: RoutePoint[][] = []

  for (const [i, p] of route.points.entries()) {
    const prev = route.points[i - 1]

    if (prev && isRouteGap(prev, p)) sections.push([p])
    else if (sections.length) sections.at(-1)!.push(p)
    else sections.push([p])
  }

  return sections
}

export function recordingGaps(route: Route) {
  const sections = routeSections(route)
  return sections.slice(1).map((section, i) => ({
    distance: section[0]!.distanceM,
    start: sections[i]!.at(-1)!.time,
    end: section[0]!.time,
  }))
}

export function photoNotes(route: Route, photos: Photo[], gaps: ReturnType<typeof recordingGaps>) {
  const notes = new Map<string, string>()
  if (route.source !== 'gpx') return notes
  for (const photo of photos) {
    const { id, gps, takenAt } = photo
    const details = []
    if (takenAt !== null && route.startAt !== null && takenAt < route.startAt) details.push('開始記錄前拍攝')
    if (takenAt !== null && route.endAt !== null && takenAt > route.endAt) details.push('結束記錄後拍攝')
    if (takenAt !== null && gaps.some(({ start, end }) => start !== null && end !== null && start < takenAt && takenAt < end)) {
      details.push('拍攝時沒有軌跡記錄')
    }
    const { nearest: near, estimated } = photoPin(route, photo)
    if (estimated && gps) {
      details.push('依拍攝時間推估位置')
    }
    if (near && near.offsetM > SNAP_TO_ROUTE_M) {
      const distance = near.offsetM < 1000 ? `${formatMetres(near.offsetM)} 公尺` : `${formatKm(near.offsetM)} 公里`
      details.push(`照片 GPS 距路線約 ${distance}`)
    }
    if (details.length) notes.set(id, details.join('・'))
  }
  return notes
}
