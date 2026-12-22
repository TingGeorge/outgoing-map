import type { Photo, PoiKind } from '../../types'
import { fileDate, formatTime } from '../../ui'

export const POI_KIND: Record<PoiKind, string> = {
  peak: '山頂',
  trailhead: '登山口',
  hut: '山屋',
  shelter: '避難小屋',
  campsite: '營地',
  viewpoint: '觀景點',
  water: '水源',
  waterfall: '瀑布',
  lake: '湖泊',
  hotspring: '溫泉',
  other_hiking: '沿途景點',
}

export function photoAlt(photo: Photo): string {
  if (photo.caption.trim()) return photo.caption.trim()
  return photo.takenAt === null ? '照片' : `${formatTime(photo.takenAt)} 拍的照片`
}

export function short(text: string, max = 200): string {
  const characters = Array.from(text)
  return characters.length > max ? `${characters.slice(0, max).join('')}…` : text
}

export function exportFileName(title: string, at: number): string {
  return `${short(title, 80).replace(/…$/, '')}-${fileDate(at)}.hiking.zip`.replace(/[/\\:*?"<>|]/g, '-')
}
