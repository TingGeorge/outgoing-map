import { useEffect, useState, useSyncExternalStore } from 'react'
import { isImporting } from '../storage'
import { Button, Card, CloseIcon, Notice, toast } from '../ui'
import { UPDATE_READY, isUpdateReady } from './update'
import s from './pwa.module.css'

export { checkForUpdate, watchForUpdates, type UpdateCheck } from './update'

const DISMISS_KEY = 'pwa-install-hint-dismissed'

interface InstallPromptEvent extends Event {
  prompt: () => Promise<unknown>
}

export async function requestPersistentStorage(): Promise<boolean> {
  try {
    const storage = navigator.storage

    if (!storage?.persist) return false
    if (await storage.persisted?.()) return true

    return await storage.persist()
  } catch {
    return false
  }
}

// The browser offers installation once, often while the key tutorial is still open. Keep the offer for the home screen.
let installPrompt: InstallPromptEvent | null = null

if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault()
    installPrompt = event as InstallPromptEvent
  })
  window.addEventListener('appinstalled', () => {
    installPrompt = null
  })
}

const WARM_DELAY_MS = 3000
const FONT_URL = /^https:\/\/fonts\.(googleapis|gstatic)\.com\//

export async function warmFonts(urls: Iterable<string>, signal: AbortSignal, retries = 0): Promise<void> {
  // A single Chinese heading can load many font subsets. Avoid a burst of
  // parallel cache requests and retry only the subsets that failed.
  let pending = [...new Set(urls)]
  for (let attempt = 0; pending.length && attempt <= retries; attempt++) {
    if (signal.aborted || !navigator.onLine) return
    if (attempt) await new Promise((resolve) => setTimeout(resolve, 800 * attempt))

    const failed: string[] = []
    for (let i = 0; i < pending.length; i += 4) {
      if (signal.aborted || !navigator.onLine) return
      await Promise.all(pending.slice(i, i + 4).map(async (url) => {
        try {
          const res = await fetch(url, { mode: 'cors', signal })
          await res.arrayBuffer()
          if (res.status >= 500) failed.push(url)
        } catch (error) {
          if (!(error instanceof DOMException && error.name === 'AbortError')) failed.push(url)
        }
      }))
    }
    pending = failed
  }
}

export function keepFontsOffline(): void {
  const sw = navigator.serviceWorker
  const style = document.querySelector<HTMLLinkElement>('link[rel="stylesheet"][href^="https://fonts.googleapis.com/"]')
  // Chromium can expose a CSSStyleSheet even when the link failed.
  const hasFaces = () => [...document.fonts].some(face => face.family.includes('Noto Sans TC'))
  if (!sw || !style || (sw.controller && hasFaces())) return

  const abort = new AbortController()
  let leaving = false

  window.addEventListener(
    'pagehide',
    () => {
      leaving = true
      abort.abort()
    },
    { once: true },
  )

  const warm = async () => {
    try {
      // Fetching just the CSS after a failed first load won't request the
      // glyphs. Reapply it while online so the browser loads the actual files.
      if (!hasFaces() && !leaving && navigator.onLine) {
        const replacement = style.cloneNode() as HTMLLinkElement
        replacement.media = 'all'
        await new Promise<void>((resolve) => {
          replacement.onload = replacement.onerror = () => resolve()
          style.replaceWith(replacement)
        })
        await new Promise(requestAnimationFrame)
      }
      await document.fonts.ready
      await new Promise((resolve) => setTimeout(resolve, WARM_DELAY_MS))
      if (leaving || !navigator.onLine) return

      const urls = performance.getEntriesByType('resource').map((e) => e.name).filter((url) => FONT_URL.test(url))
      await warmFonts(urls, abort.signal, 2)
    } catch {}
  }

  if (sw.controller) void warm()
  else sw.addEventListener('controllerchange', () => void warm(), { once: true })
}

export function isStandalone(): boolean {
  try {
    return window.matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true
  } catch {
    return false
  }
}

export function isIOS(): boolean {
  const ua = navigator.userAgent
  const iPadOS = navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1

  return /iPhone|iPad|iPod/.test(ua) || iPadOS
}

export function isDesktop(): boolean {
  return !isIOS() && !/Android|Mobi/i.test(navigator.userAgent)
}

export function isMacSafari(): boolean {
  const ua = navigator.userAgent
  return isDesktop() && /Macintosh/.test(ua) && /Safari\//.test(ua) && /Version\/(1[7-9]|[2-9]\d)/.test(ua) && !/Chrome|Chromium|CriOS|Edg|Firefox|OPR/.test(ua)
}

function wasDismissed(): boolean {
  try {
    return localStorage.getItem(DISMISS_KEY) === '1'
  } catch {
    return false
  }
}

function ShareIcon() {
  return (
    <svg className={s.share} width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-label="分享">
      <path d="M12 15V3M8 7l4-4 4 4M7 10H6a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7a2 2 0 0 0-2-2h-1" />
    </svg>
  )
}

function subscribeToUpdate(onReady: () => void) {
  addEventListener(UPDATE_READY, onReady)
  return () => removeEventListener(UPDATE_READY, onReady)
}

export function useUpdateReady(): boolean {
  return useSyncExternalStore(subscribeToUpdate, isUpdateReady)
}

export function applyUpdate(): void {
  if (isImporting()) toast('正在匯入回憶，匯入完成後再更新')
  else location.reload()
}

export function UpdateNotice() {
  if (!useUpdateReady()) return null

  return (
    <Notice tone="info" title="有新版本" action={<Button onClick={applyUpdate}>更新</Button>}>
      按一下就換成新版，回憶、照片和鑰匙都會留著。
    </Notice>
  )
}

export function InstallHint() {
  const [dismissed, setDismissed] = useState(wasDismissed)
  const [prompt, setPrompt] = useState(installPrompt)

  useEffect(() => {
    // The listener above runs first and keeps the event.
    const onPrompt = () => setPrompt(installPrompt)

    window.addEventListener('beforeinstallprompt', onPrompt)

    return () => window.removeEventListener('beforeinstallprompt', onPrompt)
  }, [])

  const ios = isIOS()
  const dock = !ios && !prompt && isMacSafari()
  const desktop = isDesktop()

  if (dismissed || isStandalone() || (!ios && !prompt && !dock)) return null

  const dismiss = () => {
    try {
      localStorage.setItem(DISMISS_KEY, '1')
    } catch {}

    setDismissed(true)
  }

  const install = async () => {
    await prompt?.prompt()
    installPrompt = null
    dismiss()
  }

  return (
    <Card tone="moss" radius="md">
      <div className={s.hint}>
        <div className={s.head}>
          <h2 className={s.title}>{desktop ? '安裝到電腦，更像 App' : '加到主畫面，更像 App'}</h2>
          <button type="button" className={s.close} aria-label="關閉提示" onClick={dismiss}>
            <CloseIcon />
          </button>
        </div>

        <p className={s.text}>
          {desktop ? '有自己的視窗，從 Dock、開始選單或應用程式清單直接打開，資料也比較不會被瀏覽器清掉。' : '全螢幕、像 App 一樣開啟，資料也比較不會被瀏覽器清掉。'}
        </p>

        {ios ? (
          <p className={s.text}>
            點 <ShareIcon /> 分享，再選「加入主畫面」。看不到分享時，先點網址列的「⋯」或「☰」；看不到「加入主畫面」時，往下捲或點「更多」。
          </p>
        ) : dock ? (
          <p className={s.text}>在 Safari 上方的選單列選「檔案」，再選「加入 Dock」。</p>
        ) : (
          <Button onClick={install}>{desktop ? '安裝到電腦' : '安裝到主畫面'}</Button>
        )}
      </div>
    </Card>
  )
}
