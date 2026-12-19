import { expect, it } from 'vitest'
import { buildRoute } from '../../core'
import type { Photo } from '../../types'
import { flightStops } from './stops'

const point = (lon: number, time: number | null, segment = 0) => ({ lat: 24, lon, time, ele: null, segment })
const day = Date.UTC(2026, 9, 31)
const hour = 3_600_000
function photo(takenAt: number | null, lon?: number): Photo {
  return { id: String(takenAt), tripId: 'trip', caption: '', fileName: '', width: 1, height: 1, takenAt,
    gps: lon === undefined ? null : { lat: 24, lon, ele: null, heading: null }, placement: { source: 'none' } }
}

it('estimates pins from continuous GPX time and never bridges an outage', () => {
  const route = buildRoute([point(121, day), point(121.01, day + hour), point(121.05, day + 2 * hour, 1), point(121.06, day + 3 * hour, 1)], [])
  const missing = photo(day + hour / 2)
  missing.placement = { source: 'track', lat: 24, lon: 121.005, ele: 50, routeDistanceM: 500 }
  const gap = photo(day + 1.5 * hour, 121.03)
  const on = photo(day + 2.5 * hour, 121.0551)
  const stops = flightStops(route, [on, photo(null, 121), gap, missing])
  expect(stops.map(s => s.id)).toEqual([missing.id, gap.id, on.id])
  expect(stops[0]!.pin?.lon).toBeCloseTo(121.005)
  expect(stops[0]!.locationNote).toBe('依拍攝時間推估位置')
  expect(stops[1]!.pin).toBeNull()
  expect(stops[1]!.locationNote).toBe('拍攝時軌跡中斷')
  expect(stops[2]!.pin).toEqual(on.gps)
  expect(stops.map(s => s.routeDistanceM / route.totalDistanceM)).toEqual([expect.closeTo(0.25), expect.closeTo(0.5), expect.closeTo(0.75)])
})

it('schedules unlocated photos around known stops even without a GPX clock', () => {
  const route = buildRoute([point(121, null), point(121.01, null)], [])
  const stops = flightStops(route, [photo(day), photo(day + hour), photo(day + 2 * hour, 121.008), photo(day + 3 * hour)])
  expect(stops.map(s => s.routeDistanceM / route.totalDistanceM)).toEqual([0, expect.closeTo(0.4), expect.closeTo(0.8), 1])
  expect(stops.filter(s => s.pin)).toHaveLength(1)
  const unlocated = flightStops(route, [photo(day), photo(day + hour)])
  expect(unlocated.map(s => s.routeDistanceM)).toEqual([0, route.totalDistanceM])
  expect(unlocated.every(s => s.pin === null)).toBe(true)
})

it('retains separate GPS stops for photos shot in the same second without a GPX clock', () => {
  const route = buildRoute([point(121, null), point(121.01, null)], [])
  const early = photo(day, 121.002)
  const late = photo(day, 121.008)
  const stops = flightStops(route, [late, early])
  expect(stops.map(s => s.pin)).toEqual([early.gps, late.gps])
  expect(stops.map(s => s.routeDistanceM / route.totalDistanceM)).toEqual([expect.closeTo(0.2), expect.closeTo(0.8)])
})

it('retains the measured fix and never pins an early or late photo at a clipped endpoint', () => {
  const route = buildRoute([point(121, day), point(121.01, day + hour)], [])
  const far = photo(day + hour / 2, 121.08)
  const stops = flightStops(route, [photo(day - 1, 121.08), far, photo(day + hour + 1, 121.08)])
  expect(stops[0]!.pin).toBeNull()
  expect(stops[1]!.pin?.lon).toBeCloseTo(121.005)
  expect(stops[1]!.gps?.lon).toBe(121.08)
  expect(far.gps?.lon).toBe(121.08)
  expect(stops[2]!.pin).toBeNull()
})

it('explains the gap to the first or last fix without inventing a pin', () => {
  const start = day
  const end = day + hour
  const route = buildRoute([point(121, start), point(121.01, end)], [])
  const times = [start - 69_000, start - 1, start, end, end + 377_000, end + 3_600_000]
  const stops = flightStops(route, times.map(time => photo(time, 121.08)))

  expect(stops.map(s => s.locationNote)).toEqual([
    '比軌跡開始早 1 分 9 秒', '比軌跡開始早不到 1 秒', '依拍攝時間推估位置',
    '依拍攝時間推估位置', '比軌跡結束晚 6 分 17 秒', '比軌跡結束晚 1 小時',
  ])
  expect(stops.map(s => s.pin?.lon)).toEqual([undefined, undefined, 121, 121.01, undefined, undefined])
})

it('distinguishes absent GPX times from a rejected clock and keeps good photo fixes', () => {
  const track = [point(121, day), point(121.01, day + hour)]
  const photos = [photo(day + 8 * hour, 121.08), photo(day + 9 * hour, 121.005)]
  const untimed = buildRoute(track.map(p => ({ ...p, time: null })), photos)
  const mismatch = buildRoute(track, photos)

  expect(flightStops(untimed, photos)[0]!.locationNote).toBe('GPX 缺少時間，無法推估位置')
  const [far, near] = flightStops(mismatch, photos)
  expect(far!.locationNote).toBe('照片與 GPX 時間對不上')
  expect(far!.pin).toBeNull()
  expect(near!.pin).toEqual(photos[1]!.gps)
  expect(near!.locationNote).toBe('')
})
