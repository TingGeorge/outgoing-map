import type { Trip } from '../../types'
import { calendarDate } from '../../ui/format'

// Full-width and half-width, 臺 and 台, and upper and lower case all count as the same letter.
function normalize(text: string): string {
  return text.normalize('NFKC').toLocaleLowerCase().replaceAll('臺', '台')
}

function dateForms(ms: number): string[] {
  const { year, month, day, weekday } = calendarDate(ms)
  return [`${year}年${month}月${day}日${weekday}`, `${year}/${month}/${day}`]
}

// 2024-11-02, 2024.11 and 11/02 all become the slash form without leading zeros.
function slashDate(word: string): string | null {
  if (!/^\d{1,4}([/.-]\d{1,2}){1,2}$/.test(word)) return null
  return word.split(/[/.-]/).map(Number).join('/')
}

// 1月 must not find 11月, so a match cannot start in the middle of a number.
function includesDate(date: string, word: string): boolean {
  for (let at = date.indexOf(word); at >= 0; at = date.indexOf(word, at + 1)) {
    if (!/\d/.test(date[at - 1] ?? '')) return true
  }
  return false
}

export function searchTrips(trips: Trip[], query: string): Trip[] {
  const words = normalize(query)
    .replace(/(\d)\s+(?=[年月日])/g, '$1')
    .replace(/([年月])\s+(?=\d)/g, '$1')
    .split(/\s+/)
    .filter(Boolean)

  return trips.filter((trip) => {
    const title = normalize(trip.title)
    const dates = [trip.startAt ?? trip.createdAt, trip.endAt ?? trip.createdAt].flatMap(dateForms)

    return words.every((word) => {
      const date = slashDate(word) ?? word
      return title.includes(word) || dates.some((form) => includesDate(form, date))
    })
  })
}
