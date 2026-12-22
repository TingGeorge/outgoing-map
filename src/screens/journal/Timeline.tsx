import { memo } from 'react'
import type { Photo, TimelineItem } from '../../types'
import { dayNumber, PhotoPreview, Polaroid, SectionTitle, formatDate, formatMetres, formatTime } from '../../ui'
import { POI_KIND, photoAlt } from './text'
import s from './journal.module.css'

const COUNT = ['', '一', '兩', '三', '四', '五', '六', '七', '八', '九', '十']

interface Props {
  items: TimelineItem[]
  notes: Map<string, string>
  loop: boolean
  onOpen: (photoId: string) => void
}

// A camera with a reset clock can be years off. Such photos keep their date but do not stretch the trip.
const DAYS_AROUND_ROUTE = 2

function trailing(item: TimelineItem) {
  return item.kind === 'photo' && (item.time === null || item.routeDistanceM === null)
}

export const Timeline = memo(function Timeline({ items, notes, loop, onOpen }: Props) {
  const cut = items.findIndex(trailing)
  const main = cut < 0 ? items : items.slice(0, cut)
  const rest = cut < 0 ? [] : items.slice(cut)

  const daysOf = (list: TimelineItem[]) => list.flatMap((item) => (item.time === null ? [] : [dayNumber(item.time)]))
  const timed = daysOf(items)
  const recorded = daysOf(items.filter((item) => item.kind === 'start' || item.kind === 'end'))
  const belongs = (day: number) =>
    !recorded.length || (day >= Math.min(...recorded) - DAYS_AROUND_ROUTE && day <= Math.max(...recorded) + DAYS_AROUND_ROUTE)

  const tripDays = timed.filter(belongs)
  const firstDay = Math.min(...tripDays)
  const dayCount = tripDays.length ? Math.max(...tripDays) - firstDay + 1 : 1
  const multiDay = dayCount > 1
  const showDays = multiDay || tripDays.length < timed.length

  const row = (item: TimelineItem) => (
    <Row
      key={keyOf(item)}
      item={item}
      note={item.kind === 'photo' ? notes.get(item.photo.id) : undefined}
      loop={loop}
      onOpen={onOpen}
    />
  )

  let day: number | null = null
  const withDays = (item: TimelineItem) => {
    if (!showDays || item.time === null) return [row(item)]
    const next = dayNumber(item.time)
    // Keep departure first without starting on “day 2” when a shot predates the first track day.
    if (item.kind === 'start' && next > firstDay) return [row(item)]
    if (next === day) return [row(item)]

    day = next
    const n = day - firstDay + 1

    return [
      <li key={`day-${n}-${keyOf(item)}`} className={s.dayHead}>
        <h3>
          {belongs(next) ? <>第 {n} 天<span>{formatDate(item.time!)}</span></> : formatDate(item.time!, true)}
        </h3>
      </li>,
      row(item),
    ]
  }

  const mainRows = main.flatMap(withDays)
  day = null
  const otherRows = rest.flatMap(withDays)

  return (
    <section className={s.timeline} aria-labelledby="journal-day">
      <SectionTitle>
        <span id="journal-day">{multiDay ? `這${COUNT[dayCount] ?? ` ${dayCount} `}天` : '這一天'}</span>
      </SectionTitle>

      {main.length > 0 && <ol className={s.rows}>{mainRows}</ol>}

      {rest.length > 0 && (
        <>
          <div className={s.restHead}>
            <h3>缺少時間或位置的照片</h3>
            <p>這些照片缺少拍攝時間或可用的位置，因此列在最後。</p>
          </div>
          <ol className={s.rows}>{otherRows}</ol>
        </>
      )}
    </section>
  )
})

function keyOf(item: TimelineItem) {
  if (item.kind === 'photo') return `photo-${item.photo.id}`
  if (item.kind === 'poi') return `poi-${item.hit.poi.id}`
  return item.kind
}

function Row({ item, note, loop, onOpen }: { item: TimelineItem; note?: string; loop: boolean; onOpen: (id: string) => void }) {
  return (
    <li className={s.row}>
      <span className={s.time}>{item.time === null ? '' : <time dateTime={new Date(item.time).toISOString()}>{formatTime(item.time)}</time>}</span>
      <div className={s.rowBody}>
        <Body item={item} note={note} loop={loop} onOpen={onOpen} />
      </div>
    </li>
  )
}

function Body({ item, note, loop, onOpen }: { item: TimelineItem; note?: string; loop: boolean; onOpen: (id: string) => void }) {
  if (item.kind === 'photo') return <PhotoCard photo={item.photo} note={note} onOpen={onOpen} />

  if (item.kind === 'poi') {
    const { poi } = item.hit

    return (
      <div className={poi.kind === 'peak' ? s.peak : s.place}>
        <span className={s.placeName}>{poi.name}</span>
        <span className={s.placeMeta}>
          {POI_KIND[poi.kind]}
          {poi.ele !== null && `　海拔 ${formatMetres(poi.ele)} 公尺`}
        </span>
      </div>
    )
  }

  const ele = item.point.ele
  const name = item.kind === 'start' ? '出發' : loop ? '回到出發點' : '抵達終點'

  return (
    <div className={s.place}>
      <span className={s.placeName}>{name}</span>
      {ele !== null && <span className={s.placeMeta}>海拔 {formatMetres(ele)} 公尺</span>}
    </div>
  )
}

function PhotoCard({ photo, note, onOpen }: { photo: Photo; note?: string; onOpen: (id: string) => void }) {
  const alt = photoAlt(photo)
  const missing = [photo.takenAt === null && '拍攝時間不詳', !photo.gps && !note && (photo.placement.source === 'track' ? '依時間推估位置' : '缺少地點資訊'), note].filter(Boolean).join('・')

  return (
    <div className={s.photoCard}>
      <Polaroid alt={alt} caption={photo.caption.trim() || undefined} meta={missing || undefined}>
        <PhotoPreview
          photoId={photo.id}
          className={s.thumb}
          alt={alt}
          aspectRatio={`${photo.width || 4} / ${photo.height || 3}`}
        />
      </Polaroid>
      <button type="button" className={s.photoHit} aria-label={`打開照片：${alt}`} onClick={() => onOpen(photo.id)} />
    </div>
  )
}
