import type { LatLon, RoutePoint } from '../types'

interface SegmentBlock {
  first: number
  last: number
  minLat: number
  maxLat: number
  minLon: number
  maxLon: number
}

const cache = new WeakMap<RoutePoint[], SegmentBlock[]>()
const SEGMENTS_PER_BLOCK = 64

// Each block includes both endpoints of every segment it bounds.
export function segmentBlocks(points: RoutePoint[]): SegmentBlock[] {
  const cached = cache.get(points)
  if (cached) return cached

  const blocks: SegmentBlock[] = []
  for (let first = 1; first < points.length; first += SEGMENTS_PER_BLOCK) {
    const last = Math.min(first + SEGMENTS_PER_BLOCK - 1, points.length - 1)
    const start = points[first - 1]!
    const block = { first, last, minLat: start.lat, maxLat: start.lat, minLon: start.lon, maxLon: start.lon }
    for (let i = first; i <= last; i++) {
      const p = points[i]!
      block.minLat = Math.min(block.minLat, p.lat)
      block.maxLat = Math.max(block.maxLat, p.lat)
      block.minLon = Math.min(block.minLon, p.lon)
      block.maxLon = Math.max(block.maxLon, p.lon)
    }
    blocks.push(block)
  }
  cache.set(points, blocks)
  return blocks
}

export function squaredDistanceToBlock(block: SegmentBlock, point: LatLon, longitudeScale: number): number {
  const dx = Math.max(block.minLon - point.lon, point.lon - block.maxLon, 0) * longitudeScale
  const dy = Math.max(block.minLat - point.lat, point.lat - block.maxLat, 0)
  return dx * dx + dy * dy
}
