// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { canShareFile, downloadFile, saveFile, saveHint } from './save-file'

const share = vi.fn(async () => {})

const fileOf = (megabytes: number) => {
  const file = new File(['x'], '影片.mp4')
  Object.defineProperty(file, 'size', { value: megabytes * 1024 * 1024 })
  return file
}

const set = (standalone: boolean) => {
  Object.defineProperty(navigator, 'standalone', { configurable: true, value: standalone })
}

beforeEach(() => {
  Object.defineProperty(navigator, 'canShare', { configurable: true, value: () => true })
  Object.defineProperty(navigator, 'share', { configurable: true, value: share })
  URL.createObjectURL = () => 'blob:x'
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  share.mockClear()
})

afterEach(() => vi.restoreAllMocks())

test('a small file goes to the share menu', async () => {
  set(true)

  expect(await saveFile(fileOf(80))).toBe('shared')
  expect(saveHint(fileOf(80))).toBeNull()
})

test('a file that iOS would silently drop is never shared, and the home screen app explains the page', async () => {
  set(true)
  const large = fileOf(120)

  expect(canShareFile(large)).toBe(false)
  expect(await saveFile(large)).toBe('opened')
  expect(share).not.toHaveBeenCalled()
  expect(saveHint(large, '儲存影片')).toContain('再選「儲存影片」')
})

test('outside the home screen app a download is a saved file', () => {
  set(false)

  expect(downloadFile(fileOf(120))).toBe('downloaded')
  expect(saveHint(fileOf(120))).toBeNull()
})
