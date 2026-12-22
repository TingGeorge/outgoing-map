import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { InstallHint, requestPersistentStorage, warmFonts } from './index'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1'
const DESKTOP = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120 Safari/537.36'

function setNavigator(props: Record<string, unknown>) {
  for (const [key, value] of Object.entries(props)) {
    Object.defineProperty(navigator, key, { value, configurable: true })
  }
}

function setStandalone(on: boolean) {
  window.matchMedia = ((query: string) => ({ matches: on && query.includes('standalone') })) as typeof window.matchMedia
}

async function render() {
  const el = document.createElement('div')
  document.body.append(el)
  const root = createRoot(el)
  await act(async () => root.render(<InstallHint />))

  return { el, root }
}

beforeEach(() => {
  localStorage.clear()
  setStandalone(false)
  setNavigator({ userAgent: DESKTOP, platform: 'MacIntel', maxTouchPoints: 0, standalone: undefined })
})

afterEach(() => {
  document.body.innerHTML = ''
  window.dispatchEvent(new Event('appinstalled'))
})

describe('requestPersistentStorage', () => {
  it('returns false when the API is missing', async () => {
    setNavigator({ storage: undefined })
    expect(await requestPersistentStorage()).toBe(false)
  })

  it('does not ask again when already persisted', async () => {
    const persist = vi.fn()
    setNavigator({ storage: { persisted: async () => true, persist } })
    expect(await requestPersistentStorage()).toBe(true)
    expect(persist).not.toHaveBeenCalled()
  })

  it('returns the answer of persist()', async () => {
    setNavigator({ storage: { persisted: async () => false, persist: async () => true } })
    expect(await requestPersistentStorage()).toBe(true)
    setNavigator({ storage: { persisted: async () => false, persist: async () => false } })
    expect(await requestPersistentStorage()).toBe(false)
  })

  it('never throws', async () => {
    setNavigator({ storage: { persisted: async () => { throw new Error('x') }, persist: async () => true } })
    expect(await requestPersistentStorage()).toBe(false)
  })
})

describe('InstallHint', () => {
  it('renders nothing on a desktop browser without an install prompt', async () => {
    const { el } = await render()
    expect(el.innerHTML).toBe('')
  })

  it('shows the share instructions on iOS Safari', async () => {
    setNavigator({ userAgent: IPHONE })
    const { el } = await render()
    expect(el.textContent).toContain('加入主畫面')
    expect(el.querySelector('svg[aria-label="分享"]')).not.toBeNull()
  })

  it('renders nothing when standalone', async () => {
    setNavigator({ userAgent: IPHONE })
    setStandalone(true)
    expect((await render()).el.innerHTML).toBe('')
    setStandalone(false)
    setNavigator({ standalone: true })
    expect((await render()).el.innerHTML).toBe('')
  })

  it('shows an install button after beforeinstallprompt and calls prompt()', async () => {
    const { el } = await render()
    const prompt = vi.fn(async () => ({}))
    const event = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), { prompt })
    await act(async () => { window.dispatchEvent(event) })
    expect(event.defaultPrevented).toBe(true)

    const button = [...el.querySelectorAll('button')].find((b) => b.textContent?.includes('安裝'))!
    await act(async () => button.click())
    expect(prompt).toHaveBeenCalled()
    expect(el.innerHTML).toBe('')
  })

  it('still offers installation when the browser asked before home was open', async () => {
    window.dispatchEvent(Object.assign(new Event('beforeinstallprompt', { cancelable: true }), { prompt: vi.fn(async () => ({})) }))

    expect((await render()).el.textContent).toContain('安裝到電腦')
  })

  it('words the install button for a computer on desktop and for the home screen on a phone', async () => {
    const fire = async () => {
      const event = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), { prompt: vi.fn(async () => ({})) })
      await act(async () => { window.dispatchEvent(event) })
    }

    const desk = await render()
    await fire()
    expect(desk.el.textContent).toContain('安裝到電腦')

    document.body.innerHTML = ''
    setNavigator({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36', platform: 'Win32', maxTouchPoints: 10 })
    const touchLaptop = await render()
    await fire()
    expect(touchLaptop.el.textContent).toContain('安裝到電腦')

    document.body.innerHTML = ''
    setNavigator({ userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36', platform: 'Linux armv8l', maxTouchPoints: 5 })
    const phone = await render()
    await fire()
    expect(phone.el.textContent).toContain('安裝到主畫面')
  })

  it('tells Safari on a Mac to add the app to the Dock', async () => {
    setNavigator({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Safari/605.1.15' })
    const { el } = await render()
    expect(el.textContent).toContain('加入 Dock')
    expect(el.querySelector('button:not([aria-label])')).toBeNull()
  })

  it('remembers the dismissal', async () => {
    setNavigator({ userAgent: IPHONE })
    const first = await render()
    await act(async () => first.el.querySelector<HTMLButtonElement>('button[aria-label="關閉提示"]')!.click())
    expect(first.el.innerHTML).toBe('')
    expect((await render()).el.innerHTML).toBe('')
  })
})

describe('warmFonts', () => {
  it('limits concurrent font requests and retries only a missing subset', async () => {
    vi.useFakeTimers()
    const urls = Array.from({ length: 11 }, (_, i) => 'https://fonts.gstatic.com/' + i)
    let active = 0
    let peak = 0
    let failures = 0
    const fetchMock = vi.fn(async (url: string) => {
      peak = Math.max(++active, peak)
      await Promise.resolve()
      active--
      if (url === urls[3] && failures++ === 0) throw new TypeError('no response')
      return { status: 200, arrayBuffer: async () => new ArrayBuffer(1) }
    })
    vi.stubGlobal('fetch', fetchMock)
    try {
      const complete = warmFonts(urls, new AbortController().signal, 2)
      await vi.runAllTimersAsync()
      await complete
      expect(peak).toBeLessThanOrEqual(4)
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([...urls, urls[3]])
    } finally {
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })

  it('stops warming on page exit even with a retry scheduled', async () => {
    vi.useFakeTimers()
    const abort = new AbortController()
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('no response'))
    vi.stubGlobal('fetch', fetchMock)
    try {
      const complete = warmFonts(['https://fonts.gstatic.com/a'], abort.signal, 2)
      await vi.advanceTimersByTimeAsync(100)
      abort.abort()
      await vi.runAllTimersAsync()
      await complete
      expect(fetchMock).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })

  it('swallows rejected, aborted and unreadable fetches without an unhandled rejection', async () => {
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)

    const body = { arrayBuffer: () => Promise.reject(new TypeError('body')) }
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('due to access control checks'))
      .mockRejectedValueOnce(new DOMException('aborted', 'AbortError'))
      .mockResolvedValueOnce(body)
    vi.stubGlobal('fetch', fetchMock)

    await warmFonts(['https://fonts.gstatic.com/a', 'https://fonts.gstatic.com/b', 'https://fonts.gstatic.com/c', 'https://fonts.gstatic.com/a'], new AbortController().signal)
    await new Promise((r) => setTimeout(r, 20))

    process.off('unhandledRejection', unhandled)
    vi.unstubAllGlobals()

    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(unhandled).not.toHaveBeenCalled()
  })
})
