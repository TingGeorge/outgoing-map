export const DISPLAY_TIME_ZONE = 'Asia/Taipei'

const dateParts = new Intl.DateTimeFormat('zh-TW', {
  timeZone: DISPLAY_TIME_ZONE,
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  weekday: 'short',
})

const clock = new Intl.DateTimeFormat('en-GB', {
  timeZone: DISPLAY_TIME_ZONE,
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
})

export function calendarDate(ms: number) {
  const all = dateParts.formatToParts(ms)
  const part = (type: string) => all.find((p) => p.type === type)?.value ?? ''
  return { year: part('year'), month: part('month'), day: part('day'), weekday: part('weekday') }
}

// Calendar days in the display zone, independent of the device's zone and locale date syntax.
export function dayNumber(ms: number): number {
  const { year, month, day } = calendarDate(ms)
  return Date.UTC(+year, +month - 1, +day) / 86_400_000
}

export function fileDate(ms: number): string {
  const { year, month, day } = calendarDate(ms)
  return [year, month.padStart(2, '0'), day.padStart(2, '0')].join('-')
}

export function exportFileName(title: string, at: number): string {
  const start = Array.from(title).slice(0, 80).join('')
  return `${start}-${fileDate(at)}.hiking.zip`.replace(/[/\\:*?"<>|]/g, '-')
}

export function sizeLabel(bytes: number): string {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

export function formatDate(ms: number, withYear = false): string {
  const { year, month, day, weekday } = calendarDate(ms)
  return `${withYear ? year + ' 年 ' : ''}${month} 月 ${day} 日　${weekday}`
}

export function formatPhotoSpan(start: number, end: number): string {
  const from = formatTime(start)
  const to = formatTime(end)
  if (dayNumber(start) === dayNumber(end)) return from === to ? from : `${from} 到 ${to}`
  const dateTime = (ms: number) => {
    const { month, day } = calendarDate(ms)
    return `${month}/${day} ${formatTime(ms)}`
  }
  return `${dateTime(start)} 到 ${dateTime(end)}`
}

export function formatDateRange(startMs: number | null, endMs: number | null, withYear = false): string {
  if (startMs === null || endMs === null || endMs < startMs) {
    const only = startMs ?? endMs
    return only === null ? '' : formatDate(only, withYear)
  }

  const a = calendarDate(startMs)
  const b = calendarDate(endMs)
  const start = formatDate(startMs, withYear || a.year !== b.year)

  if (a.year !== b.year) return `${start} – ${formatDate(endMs, true)}`
  if (a.month !== b.month) return `${start} – ${formatDate(endMs)}`
  if (a.day !== b.day) return `${start} – ${b.day} 日　${b.weekday}`
  return start
}

export function formatTime(ms: number): string {
  return clock.format(ms)
}

export function formatKm(metres: number): string {
  return (metres / 1000).toFixed(metres < 10_000 ? 1 : 0)
}

export function formatMetres(metres: number): string {
  return String(Math.round(metres))
}

export function formatDuration(ms: number): string {
  const minutes = Math.round(ms / 60_000)
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`
}
