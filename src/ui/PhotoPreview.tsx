import { useEffect, useRef, useState, type ReactNode } from 'react'
import { getPhotoUrl } from '../storage'

type Props = {
  photoId?: string | null
  className?: string
  alt: string
  aspectRatio?: string
  children?: ReactNode
}

export function PhotoPreview({ photoId, className, alt, aspectRatio, children }: Props) {
  const frame = useRef<HTMLDivElement>(null)
  const [near, setNear] = useState(false)

  // Only show the illustrated fallback after both copies fail, never between photo loads.
  const [src, setSrc] = useState<string | null>()

  useEffect(() => {
    const node = frame.current
    if (!node || !photoId) {
      return
    }

    const observer = new IntersectionObserver(entries => {
      setNear(entries.at(-1)?.isIntersecting === true)
    }, { rootMargin: '240px 0px' })
    observer.observe(node)
    return () => observer.disconnect()
  }, [photoId])

  useEffect(() => {
    const node = frame.current
    if (!near || !photoId || !node) {
      return
    }

    let cancelled = false
    let current: string | undefined
    let thumb: HTMLImageElement | undefined

    const load = async (size: 'thumb' | 'full') => {
      let url: string | undefined
      try {
        url = await getPhotoUrl(photoId, size)
        if (!url || cancelled) {
          return
        }

        const image = new Image()
        image.src = url
        await image.decode()
        if (cancelled) {
          return
        }

        if (current) {
          URL.revokeObjectURL(current)
        }
        current = url
        setSrc(url)
        return image
      } catch {
        // Keep the current preview if the other copy cannot be read or decoded.
        return undefined
      } finally {
        if (!cancelled && size === 'full' && !current) {
          setSrc(null)
        }
        if (url && url !== current) {
          URL.revokeObjectURL(url)
        }
      }
    }

    const checkSize = () => {
      if (cancelled) {
        return
      }

      // With object-fit: cover, either dimension can force an upscale after cropping.
      const scale = window.devicePixelRatio
      const width = node.clientWidth * scale
      const height = node.clientHeight * scale
      if (thumb && width <= thumb.naturalWidth && height <= thumb.naturalHeight) {
        return
      }

      resize.disconnect()
      window.removeEventListener('resize', checkSize)
      void load('full')
    }

    const resize = new ResizeObserver(checkSize)
    const preview = async () => {
      thumb = await load('thumb')
      if (!cancelled) {
        resize.observe(node)
        window.addEventListener('resize', checkSize)
        checkSize()
      }
    }

    void preview()
    return () => {
      cancelled = true
      resize.disconnect()
      window.removeEventListener('resize', checkSize)
      if (current) {
        URL.revokeObjectURL(current)
      }
      setSrc(undefined)
    }
  }, [near, photoId])

  const fallback = !photoId || src === null ? children : null
  return (
    <div ref={frame} className={className} style={{ aspectRatio }}>
      {src ? <img src={src} alt={alt} decoding="async" /> : fallback}
    </div>
  )
}
