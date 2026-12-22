import { expect, test } from 'vitest'
import type { Trip } from '../../types'
import { searchTrips } from './search'

const trip = (title: string, date: string) => ({
  title,
  startAt: Date.parse(`${date}T01:00:00Z`),
  endAt: Date.parse(`${date}T05:00:00Z`),
}) as Trip

const trips = [trip('玉山 Main Peak', '2024-11-02'), trip('臺灣大學步道', '2023-01-12'), trip('1151219笠頂山', '2026-12-19')]
const found = (query: string) => searchTrips(trips, query).map((t) => t.title)

test.each([
  '2024/11', '2024-11-02', '2024.11', '11/2', '11/02', '11月', '11 月 2 日', '2024年11月', '2024 年 11 月', '２０２４', '玉山 2024', 'ＭＡＩＮ', 'peak 玉山',
])('%s finds only the 2024 trip', (query) => {
  expect(found(query)).toEqual(['玉山 Main Peak'])
})

test('1月 finds January, not November', () => {
  expect(found('1月')).toEqual(['臺灣大學步道'])
})

test('台 finds 臺, and a date inside a title still matches', () => {
  expect(found('台灣')).toEqual(['臺灣大學步道'])
  expect(found('1151219')).toEqual(['1151219笠頂山'])
})

test('an empty search shows everything, an unknown word nothing', () => {
  expect(found('  ')).toHaveLength(3)
  expect(found('雪山')).toEqual([])
})
