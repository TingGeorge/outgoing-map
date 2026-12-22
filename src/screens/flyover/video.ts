import { fileDate } from '../../ui/format'
import { VIDEO_LONG, VIDEO_SHORT } from './flight'
import { INTRO_MS, OUTRO_MS, type CaptureView, type Flight } from './engine'

export interface VideoFormat {
  mime: string
  type: string
  ext: 'mp4' | 'webm'
}

const CANDIDATES: [string, VideoFormat['ext']][] = [
  ['video/mp4;codecs=avc1', 'mp4'],
  ['video/mp4', 'mp4'],
  ['video/webm;codecs=vp9', 'webm'],
  ['video/webm;codecs=vp8', 'webm'],
  ['video/webm', 'webm'],
]

export function videoFormat(): VideoFormat | null {
  try {
    if (typeof MediaRecorder === 'undefined' || typeof HTMLCanvasElement.prototype.captureStream !== 'function') return null

    for (const [mime, ext] of CANDIDATES) {
      if (MediaRecorder.isTypeSupported(mime)) return { mime, type: mime.split(';')[0]!, ext }
    }
  } catch {}

  return null
}

export const FPS = 30

export function videoSize(width: number, height: number, maxLong = VIDEO_LONG, maxShort = VIDEO_SHORT): { width: number; height: number } {
  const w = Math.max(width, 2)
  const h = Math.max(height, 2)
  const long = Math.max(w, h)
  const short = Math.min(w, h)
  const k = Math.min(1, maxLong / long, maxShort / short)
  const even = (n: number) => Math.max(2, Math.floor((n * k) / 2) * 2)

  return { width: even(w), height: even(h) }
}

export function videoBitrate(width: number, height: number): number {
  return Math.round(Math.min(12_000_000, Math.max(2_500_000, width * height * FPS * 0.18)))
}

export function videoFileName(title: string, at: number, ext: VideoFormat['ext']): string {
  const name = title.length > 80 ? title.slice(0, 80) : title
  return `${name}-${fileDate(at)}-立體播放.${ext}`.replace(/[/\\:*?"<>|]/g, '-')
}

export const INTRO_S = INTRO_MS / 1000
export const OUTRO_S = OUTRO_MS / 1000

export function videoSeconds(flightSeconds: number, speed: number): number {
  return Math.round(INTRO_S + flightSeconds / speed + OUTRO_S)
}

export interface VideoStop {
  caption: string
  meta?: string
  locationNote: string
  url: () => Promise<string | undefined>
}

export interface VideoOverlay {
  title: string
  subtitle: string
  stops: VideoStop[]
  attribution: string[]
  status: (info: CaptureView['info']) => string
}

export interface VideoHooks {
  progress(fraction: number, seconds: number): void
  done(blob: Blob): void
  fail(): void
}

export interface VideoRecording {
  cancel(): void
}

const COLOR = {
  card: 'rgba(255, 255, 255, 0.96)',
  ink: '#18271A',
  muted: '#4E5F53',
  accent: '#B84A22',
  white: '#FFFFFF',
  paper: '#FFFFFF',
  ground: '#E9E6D6',
}

const MIN_VISIBLE_MS = 250
const POP_OUT_MS = 200
const HOLD_END_MS = 700

interface Pic {
  img: HTMLImageElement | null
  failed: boolean
}

export function recordFlight(flight: Flight, format: VideoFormat, overlay: VideoOverlay, hooks: VideoHooks): VideoRecording {
  const out = document.createElement('canvas')
  const ctx = out.getContext('2d', { alpha: false })!
  const chunks: Blob[] = []
  const pics = new Map<number, Pic>()
  const style = getComputedStyle(document.documentElement)
  const hand = style.getPropertyValue('--font-hand').trim() || 'serif'
  const body = style.getPropertyValue('--font-body').trim() || 'sans-serif'

  let recorder: MediaRecorder | null = null
  let stream: MediaStream | undefined
  let sized = false
  let overlayScale = 0
  let statusBelow: boolean | null = null
  let finished = false
  let delivering = false
  let settledAt = 0
  let started = 0
  let current = -1
  let leaving = -1
  let changedAt = 0
  let photoVisibleAt = 0
  let lastProgress = -1
  let lastSecond = -1

  const end = () => {
    if (finished) return
    finished = true
    flight.capture(null)
    pics.forEach((p) => p.img && URL.revokeObjectURL(p.img.src))
    pics.clear()
    try {
      if (recorder && recorder.state !== 'inactive') recorder.stop()
    } catch {}
    stream?.getTracks().forEach((track) => track.stop())
  }

  const fail = () => {
    if (finished && !delivering) return
    delivering = false
    end()
    hooks.fail()
  }

  const load = (i: number) => {
    if (i < 0 || i >= overlay.stops.length || pics.has(i)) return

    const pic: Pic = { img: null, failed: false }
    pics.set(i, pic)

    void overlay.stops[i]!.url().then(
      (url) => {
        if (!url) return void (pic.failed = true)
        const img = new Image()
        img.onload = () => {
          if (finished || pics.get(i) !== pic) URL.revokeObjectURL(url)
          else pic.img = img
        }
        img.onerror = () => {
          pic.failed = true
          URL.revokeObjectURL(url)
        }
        img.src = url
      },
      () => (pic.failed = true),
    )
  }

  const evict = (keepFrom: number) => {
    for (const [i, p] of pics) {
      if (i >= keepFrom) continue
      if (p.img) URL.revokeObjectURL(p.img.src)
      pics.delete(i)
    }
  }

  const start = (w: number, h: number) => {
    out.width = w
    out.height = h

    ctx.imageSmoothingQuality = 'high'
    try {
      stream = out.captureStream(FPS)
      const r = new MediaRecorder(stream, { mimeType: format.mime, videoBitsPerSecond: videoBitrate(w, h) })
      r.ondataavailable = (e) => e.data.size > 0 && chunks.push(e.data)
      r.onerror = fail
      r.onstop = () => {
        if (!delivering) return
        delivering = false
        if (chunks.length === 0) hooks.fail()
        else hooks.done(new Blob(chunks, { type: format.type }))
      }
      recorder = r
      r.start(1000)
    } catch {
      return fail()
    }
    started = performance.now()
  }

  const finish = () => {
    if (finished) return
    if (!recorder || recorder.state === 'inactive') return fail()
    delivering = true
    end()
  }

  const draw = (view: CaptureView) => {
    if (finished) return false

    try {
      return paint(view)
    } catch {
      fail()
      return false
    }
  }

  const paint = (view: CaptureView) => {
    if (!sized) {
      sized = true
      const size = videoSize(view.canvas.width, view.canvas.height)
      start(size.width, size.height)
      if (finished) return false
    }

    const W = out.width
    const H = out.height
    const vw = Math.max(view.width, 1)
    const vh = Math.max(view.height, 1)
    // Keep labels and photos at their original size if the screen rotates during capture.
    const k = overlayScale ||= Math.min(W / vw, H / vh, W / 260, H / 320)
    const m = Math.max(W / vw, H / vh)
    const ox = (W - vw * m) / 2
    const oy = (H - vh * m) / 2
    const now = performance.now()

    // Decided once with a long status, so the card does not change shape during the movie.
    if (statusBelow === null) {
      ctx.font = `500 ${13 * k}px ${body}`
      const longest = overlay.status({ ...view.info, distanceM: 99_900, eleM: 3_999 })
      statusBelow = overlay.subtitle !== '' && ctx.measureText(besideDate(longest)).width > titleRoom(k, W)
    }

    ctx.fillStyle = COLOR.ground
    ctx.fillRect(0, 0, W, H)
    ctx.drawImage(view.canvas, ox, oy, vw * m, vh * m)

    for (const pin of view.stops) {
      if (!pin) continue
      const p = view.project(...pin)
      if (p.x < -20 || p.y < -20 || p.x > vw + 20 || p.y > vh + 20) continue
      dot(ctx, ox + p.x * m, oy + p.y * m, 5.5 * k, COLOR.white, COLOR.accent, 3 * k, 4 * k)
    }

    const at = view.project(view.hiker[0], view.hiker[1])
    const hiker = { x: ox + at.x * m, y: oy + at.y * m }
    dot(ctx, hiker.x, hiker.y, 9.5 * k, COLOR.accent, COLOR.white, 3 * k, 8 * k)

    if (view.shown !== current) {
      if (view.shown >= 0) {
        current = view.shown
        leaving = -1
        load(current)
        load(current + 1)
        evict(current)
      } else {
        leaving = current
        current = -1
      }
      changedAt = now
      photoVisibleAt = 0
    }

    const showing = current >= 0 ? current : leaving
    if (showing >= 0) {
      const age = now - changedAt
      const appear = current >= 0 ? 1 : 1 - Math.min(age / POP_OUT_MS, 1)
      if (current < 0 && age >= POP_OUT_MS) leaving = -1
      else {
        drawPhoto(ctx, k, showing, appear)
      }
    }

    const status = overlay.status(view.info)
    titleCard(ctx, k, W, overlay.title, statusBelow ? [overlay.subtitle, status] : [besideDate(status)])
    credits(ctx, k, W, H, overlay.attribution)

    const progress = Math.round(view.info.fraction * 200) / 200
    const seconds = Math.floor((now - started) / 1000)
    if (progress !== lastProgress || seconds !== lastSecond) {
      lastProgress = progress
      lastSecond = seconds
      hooks.progress(view.info.fraction, seconds)
    }

    if (view.settled) {
      settledAt ||= now
      if (now - settledAt >= HOLD_END_MS) finish()
    }

    const pic = pics.get(current)
    if (current < 0 || pic?.failed) return true
    if (!pic?.img) return false
    photoVisibleAt ||= now
    return now - photoVisibleAt >= MIN_VISIBLE_MS
  }

  function drawPhoto(c: CanvasRenderingContext2D, k: number, index: number, opacity: number) {
    const img = pics.get(index)?.img
    if (!img) {
      return
    }

    const stop = overlay.stops[index]!
    const { width, height } = c.canvas
    const pad = 6 * k
    const textHeight = ((stop.caption ? 22 : 0) + (stop.meta ? 20 : 0) + (stop.locationNote ? 18 : 0)) * k

    // Keep the whole image between the title and credits, even for a portrait shot in a landscape movie.
    const top = (statusBelow ? 108 : 88) * k
    const bottom = height - (width < 480 * k ? 78 : 58) * k
    const room = Math.max(1, bottom - top - textHeight - 2 * pad)
    const scale = Math.min((width - 36 * k) / img.naturalWidth, room / img.naturalHeight)
    const w = Math.max(1, Math.round(img.naturalWidth * scale))
    const h = Math.max(1, Math.round(img.naturalHeight * scale))
    const frameWidth = Math.max(w, 220 * k) + 2 * pad
    const frameHeight = h + textHeight + 2 * pad
    const y = Math.round(top + (bottom - top - frameHeight) / 2)

    c.save()
    c.globalAlpha = opacity
    c.fillStyle = COLOR.paper
    c.shadowColor = 'rgba(0, 0, 0, 0.38)'
    c.shadowBlur = 24 * k
    c.shadowOffsetY = 10 * k
    roundRect(c, (width - frameWidth) / 2, y, frameWidth, frameHeight, 6 * k)
    c.fill()
    c.shadowColor = 'transparent'
    c.drawImage(img, Math.round((width - w) / 2), Math.round(y + pad), w, h)

    const maxText = frameWidth - 2 * pad
    let baseline = y + pad + h
    c.textAlign = 'center'
    c.fillStyle = COLOR.ink
    if (stop.caption) {
      c.font = `700 ${15 * k}px ${hand}`
      baseline += 21 * k
      c.fillText(ellipsis(c, stop.caption, maxText), width / 2, baseline)
    }
    if (stop.meta) {
      c.fillStyle = COLOR.muted
      c.font = `500 ${13 * k}px ${body}`
      baseline += 18 * k
      c.fillText(stop.meta, width / 2, baseline, maxText)
      if (stop.locationNote) {
        c.fillText(stop.locationNote, width / 2, baseline + 17 * k, maxText)
      }
    }
    c.restore()
  }

  function besideDate(status: string) {
    return overlay.subtitle ? `${overlay.subtitle}　${status}` : status
  }

  function titleRoom(k: number, W: number) {
    return Math.min(W - 32 * k, 520 * k) - 32 * k
  }

  function titleCard(c: CanvasRenderingContext2D, k: number, W: number, title: string, rows: string[]) {
    const x = 16 * k
    const y = 16 * k
    const room = titleRoom(k, W)

    c.save()
    c.font = `700 ${20 * k}px ${hand}`
    const t = ellipsis(c, title, room)
    const tw = c.measureText(t).width
    c.font = `500 ${13 * k}px ${body}`
    const lines = rows.map((row) => ellipsis(c, row, room))
    const w = Math.max(tw, ...lines.map((line) => c.measureText(line).width)) + 32 * k
    const h = (44 + 20 * lines.length) * k

    c.shadowColor = 'rgba(0, 0, 0, 0.25)'
    c.shadowBlur = 14 * k
    c.shadowOffsetY = 4 * k
    c.fillStyle = COLOR.card
    roundRect(c, x, y, w, h, 18 * k)
    c.fill()
    c.shadowColor = 'transparent'

    c.fillStyle = COLOR.ink
    c.font = `700 ${20 * k}px ${hand}`
    c.fillText(t, x + 16 * k, y + 30 * k)
    c.fillStyle = COLOR.muted
    c.font = `500 ${13 * k}px ${body}`
    lines.forEach((line, i) => c.fillText(line, x + 16 * k, y + (52 + 20 * i) * k))
    c.restore()
  }

  function credits(c: CanvasRenderingContext2D, k: number, W: number, H: number, lines: string[]) {
    c.save()
    c.font = `500 ${11 * k}px ${body}`
    const max = W - 24 * k
    const rows = lines.flatMap((l) => (c.measureText(l).width + 16 * k > max ? wrap(c, l, max - 16 * k) : [l]))
    const lh = 16 * k
    const w = Math.min(Math.max(...rows.map((r) => c.measureText(r).width)) + 16 * k, max)
    const h = rows.length * lh + 6 * k
    const x = W - 12 * k - w
    const y = H - 12 * k - h

    c.fillStyle = 'rgba(251, 251, 244, 0.85)'
    roundRect(c, x, y, w, h, 10 * k)
    c.fill()
    c.fillStyle = COLOR.ink
    rows.forEach((r, n) => c.fillText(r, x + 8 * k, y + 3 * k + lh * (n + 1) - 4 * k))
    c.restore()
  }

  load(0)
  flight.capture(draw)

  return {
    cancel() {
      delivering = false
      end()
    },
  }
}

function dot(c: CanvasRenderingContext2D, x: number, y: number, r: number, fill: string, ring: string, width: number, shadow: number) {
  c.save()
  c.shadowColor = 'rgba(0, 0, 0, 0.45)'
  c.shadowBlur = shadow
  c.shadowOffsetY = shadow / 4
  c.beginPath()
  c.arc(x, y, r + width / 2, 0, Math.PI * 2)
  c.fillStyle = ring
  c.fill()
  c.shadowColor = 'transparent'
  c.beginPath()
  c.arc(x, y, r - width / 2, 0, Math.PI * 2)
  c.fillStyle = fill
  c.fill()
  c.restore()
}

function roundRect(c: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  c.beginPath()
  c.moveTo(x + r, y)
  c.arcTo(x + w, y, x + w, y + h, r)
  c.arcTo(x + w, y + h, x, y + h, r)
  c.arcTo(x, y + h, x, y, r)
  c.arcTo(x, y, x + w, y, r)
  c.closePath()
}

function ellipsis(c: CanvasRenderingContext2D, text: string, max: number): string {
  if (c.measureText(text).width <= max) return text

  const chars = Array.from(text)
  let lo = 0
  let hi = chars.length
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (c.measureText(`${chars.slice(0, mid).join('')}…`).width <= max) lo = mid
    else hi = mid - 1
  }

  return `${chars.slice(0, lo).join('')}…`
}

function wrap(c: CanvasRenderingContext2D, text: string, max: number): string[] {
  const words = text.match(/[^ ,，、]*[ ,，、]*/g)!.filter(Boolean)
  const rows: string[] = []
  let row = ''

  for (const w of words) {
    if (row && c.measureText(row + w).width > max) {
      rows.push(row.trimEnd())
      row = w.trimStart()
    } else {
      row += w
    }
  }

  if (row) rows.push(row)
  return rows
}
