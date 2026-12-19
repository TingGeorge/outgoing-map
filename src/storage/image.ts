const FULL_EDGE = 4096
const FULL_PIXELS = 12_800_000
const THUMB_EDGE = 960

const ROTATED_2X1 =
  '/9j/4QAiRXhpZgAATU0AKgAAAAgAAQESAAMAAAABAAYAAAAAAAD/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/wAALCAABAAIBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAB//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AQH//2Q=='

let autoRotates: Promise<boolean> | undefined

function browserAppliesOrientation(): Promise<boolean> {
  autoRotates ??= (async () => {
    const bytes = Uint8Array.from(atob(ROTATED_2X1), (c) => c.charCodeAt(0))
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }))
    const rotated = bitmap.height > bitmap.width
    bitmap.close()
    return rotated
  })().catch((e: unknown) => {
    autoRotates = undefined
    throw e
  })

  return autoRotates
}

export interface Rendered {
  width: number
  height: number
  full: Blob | null
  thumb: Blob
}

export async function renderImage(file: Blob, orientation: number, withFull: boolean, jpeg = false): Promise<Rendered> {
  const manual = (await browserAppliesOrientation()) ? 1 : orientation
  const bitmap = await createImageBitmap(file)
  let full: HTMLCanvasElement | undefined
  let thumb: HTMLCanvasElement | undefined

  try {
    // Avoid a second large RGBA allocation and lossy JPEG generation for ordinary camera files.
    const pixels = bitmap.width * bitmap.height
    const longest = Math.max(bitmap.width, bitmap.height)
    const preserve = jpeg && orientation === 1 && longest <= FULL_EDGE && pixels <= FULL_PIXELS && file.size <= 16 * 1024 * 1024
    if (withFull && !preserve) {
      const limit = Math.min(FULL_EDGE, longest * Math.sqrt(FULL_PIXELS / pixels))
      full = draw(bitmap, limit, manual)
    }
    thumb = draw(bitmap, THUMB_EDGE, manual)
    return {
      width: full?.width ?? bitmap.width,
      height: full?.height ?? bitmap.height,
      full: !withFull ? null : full ? await encode(full, 0.94) : file.slice(0, file.size, 'image/jpeg'),
      thumb: await encode(thumb, 0.9),
    }
  } finally {
    if (thumb) release(thumb)
    if (full) release(full)
    bitmap.close()
  }
}

function draw(source: ImageBitmap, maxEdge: number, orientation: number): HTMLCanvasElement {
  const scale = Math.min(1, maxEdge / Math.max(source.width, source.height))
  const w = Math.max(1, Math.round(source.width * scale))
  const h = Math.max(1, Math.round(source.height * scale))
  const swap = orientation >= 5 && orientation <= 8

  const canvas = document.createElement('canvas')
  canvas.width = swap ? h : w
  canvas.height = swap ? w : h

  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('canvas unavailable')

  // Composite transparent PNGs on paper instead of JPEG's default black.
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'

  const transforms: Record<number, [number, number, number, number, number, number]> = {
    2: [-1, 0, 0, 1, w, 0],
    3: [-1, 0, 0, -1, w, h],
    4: [1, 0, 0, -1, 0, h],
    5: [0, 1, 1, 0, 0, 0],
    6: [0, 1, -1, 0, h, 0],
    7: [0, -1, -1, 0, h, w],
    8: [0, -1, 1, 0, 0, w],
  }

  const t = transforms[orientation]
  if (t) ctx.transform(...t)

  ctx.drawImage(source, 0, 0, w, h)
  return canvas
}

function encode(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('encode failed'))), 'image/jpeg', quality),
  )
}

function release(canvas: HTMLCanvasElement) {
  canvas.width = 0
  canvas.height = 0
}
