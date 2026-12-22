import { expect, it } from 'vitest'
import { short } from './text'

it('shortens a long title without cutting an emoji in half', () => {
  expect(short('山'.repeat(3) + '⛰️🏕🌄', 5)).toBe('山山山⛰️…')
  expect(short('🏕🌄', 1)).toBe('🏕…')
  expect(short('🏕🌄', 2)).toBe('🏕🌄')
})
