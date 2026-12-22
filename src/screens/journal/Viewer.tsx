import { useCallback, useEffect, useRef, useState, type CSSProperties, type PointerEvent } from 'react'
import { photoPin } from '../../core'
import { TEXT_LIMITS, deletePhoto, getPhotoUrl, updatePhoto, updateTrip } from '../../storage'
import type { Photo, Route } from '../../types'
import {
  BackIcon,
  Button,
  CheckIcon,
  ChevronRightIcon,
  CloseIcon,
  ConfirmDialog,
  IconButton,
  PhotoIcon,
  Spinner,
  TrashIcon,
  formatDate,
  formatMetres,
  formatTime,
} from '../../ui'
import { useAutosave } from './drafts'
import { useBackToClose } from './overlays'
import { release } from './urls'
import { photoAlt } from './text'
import s from './journal.module.css'

interface Props {
  route: Route
  photos: Photo[]
  photoId: string
  notes: Map<string, string>
  tripId: string
  coverId: string | null
  onSelect: (id: string) => void
  onClose: () => void
  reload: () => Promise<void>
}

const SWIPE_PX = 50
const CAPTION_DEBOUNCE_MS = 800
const KEYBOARD_MIN_PX = 120

export function Viewer({ route, photos, notes, photoId, tripId, coverId, onSelect, onClose, reload }: Props) {
  const ref = useRef<HTMLDialogElement>(null)
  const index = Math.max(0, photos.findIndex((p) => p.id === photoId))
  const photo = photos[index]

  const prev = index > 0 ? photos[index - 1] : undefined
  const next = photos[index + 1]

  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')

  useBackToClose(confirm && !busy, () => setConfirm(false))

  const [opener] = useState(() => document.activeElement as HTMLElement | null)

  useEffect(() => {
    return () => {
      // Saving a caption rebuilds the map pins, so the pin that opened this may be a new element now.
      const pin = opener?.dataset.photo && document.querySelector<HTMLElement>(`[data-photo="${opener.dataset.photo}"]`)
      const back = opener?.isConnected ? opener : pin
      if (back) back.focus({ preventScroll: true })
    }
  }, [opener])

  useEffect(() => {
    const dialog = ref.current
    if (dialog && !dialog.open) {
      dialog.showModal()
      dialog.focus()
    }
  }, [])

  // iOS lays the keyboard over the page instead of making it shorter, so lift the panel above it.
  useEffect(() => {
    const view = window.visualViewport
    const dialog = ref.current
    if (!view || !dialog) return

    const fit = () => {
      const hidden = innerHeight - view.height
      const keyboard = view.scale === 1 && hidden > KEYBOARD_MIN_PX
      dialog.style.top = keyboard ? `${view.offsetTop}px` : ''
      dialog.style.setProperty('--keyboard', keyboard ? `${hidden}px` : '0px')
    }

    view.addEventListener('resize', fit)
    view.addEventListener('scroll', fit)
    return () => {
      view.removeEventListener('resize', fit)
      view.removeEventListener('scroll', fit)
    }
  }, [])

  // A button that disappears or turns disabled drops the focus, and the arrow keys with it.
  useEffect(() => {
    const focused = document.activeElement
    if (focused === document.body || focused?.matches(':disabled')) ref.current?.focus()
  })

  useEffect(() => setMessage(''), [photoId])

  const go = useCallback((p: Photo | undefined) => p && onSelect(p.id), [onSelect])

  const swipe = useRef<{ x: number; y: number } | null>(null)

  const down = (e: PointerEvent) => {
    swipe.current = { x: e.clientX, y: e.clientY }
  }

  const up = (e: PointerEvent) => {
    const start = swipe.current
    swipe.current = null
    if (!start) return

    const dx = e.clientX - start.x
    const dy = e.clientY - start.y
    if (Math.abs(dx) < SWIPE_PX || Math.abs(dx) < Math.abs(dy) * 1.5) return

    go(dx < 0 ? next : prev)
  }

  if (!photo) return null

  // A GPS far from the route is not where the photo was taken. The map uses the track then, and so does this panel.
  const { pin, estimated } = photoPin(route, photo)
  const gps = estimated ? null : photo.gps
  const position = gps ?? pin
  const isCover = coverId === photo.id

  const setCover = async () => {
    setBusy(true)

    try {
      await updateTrip(tripId, { coverPhotoId: photo.id })
      await reload()
      setMessage('已設為這篇回憶的封面')
    } catch (e) {
      setMessage((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const remove = async () => {
    setBusy(true)

    try {
      await deletePhoto(photo.id)
      const after = next ?? prev
      await reload()
      setConfirm(false)

      if (!after) onClose()
      // Back may have closed the viewer while the photo was being deleted.
      else if (ref.current) onSelect(after.id)
    } catch (e) {
      setConfirm(false)
      setMessage((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <dialog
      ref={ref}
      className={s.viewer}
      tabIndex={-1}
      aria-label="照片"
      onCancel={(e) => {
        e.preventDefault()
        if (!confirm) onClose()
      }}
      onKeyDown={(e) => {
        if (e.target instanceof HTMLTextAreaElement || confirm) return
        if (e.altKey || e.metaKey || e.ctrlKey) return
        if (e.key === 'ArrowLeft') go(prev)
        if (e.key === 'ArrowRight') go(next)
      }}
    >
      <div className={s.viewerTop}>
        <IconButton label="關閉照片" variant="dark" onClick={onClose}>
          <CloseIcon />
        </IconButton>
        <span className={s.viewerCount} aria-live="polite">
          第 {index + 1} 張，共 {photos.length} 張
        </span>
      </div>

      <div className={s.stage} onPointerDown={down} onPointerUp={up} onPointerCancel={() => (swipe.current = null)}>
        <div className={s.frame} style={{ '--ar': `${photo.width} / ${photo.height}` } as CSSProperties}>
          <FullImage key={photo.id} photo={photo} />

          {prev && (
            <span className={s.prev}>
              <IconButton label="上一張" variant="dark" onClick={() => go(prev)}>
                <BackIcon />
              </IconButton>
            </span>
          )}
          {next && (
            <span className={s.next}>
              <IconButton label="下一張" variant="dark" onClick={() => go(next)}>
                <ChevronRightIcon />
              </IconButton>
            </span>
          )}
        </div>
      </div>

      <div className={s.viewerPanel}>
        <p className={s.viewerMeta}>
          {photo.takenAt !== null ? (
            <span>
              {formatDate(photo.takenAt)}　{formatTime(photo.takenAt)}
            </span>
          ) : <span>拍攝時間不詳</span>}
          <span>{position?.ele == null ? '海拔不詳' : `${gps ? '照片海拔' : '軌跡海拔'} ${formatMetres(position.ele)} 公尺`}</span>
        </p>
        {/* The note below already explains a position that replaces the photo's own GPS. */}
        {!(estimated && photo.gps) && (
          <p className={s.viewerPlace}>{gps ? '位置來自照片 GPS' : position ? '位置依拍攝時間及軌跡推估' : '照片位置不詳'}</p>
        )}

        {notes.has(photo.id) && <p className={s.viewerPlace}>{notes.get(photo.id)}</p>}
        <Caption key={photo.id} photo={photo} reload={reload} />

        <div className={s.viewerActions}>
          <Button variant="ghost" inline icon={isCover ? <CheckIcon size={20} /> : <PhotoIcon size={20} />} onClick={setCover} disabled={busy || isCover}>
            {isCover ? '這是封面' : '設為封面'}
          </Button>
          <Button variant="ghost" inline icon={<TrashIcon size={20} />} onClick={() => setConfirm(true)} disabled={busy}>
            刪除照片
          </Button>
        </div>

        <p className={s.viewerMessage} role="status">
          {message}
        </p>
      </div>

      <ConfirmDialog
        open={confirm}
        danger
        busy={busy}
        title="刪除這張照片？"
        message="照片和它的說明會從這篇回憶刪除，無法復原。"
        confirmLabel="刪除"
        onConfirm={remove}
        onCancel={() => setConfirm(false)}
      />
    </dialog>
  )
}

function FullImage({ photo }: { photo: Photo }) {
  const [url, setUrl] = useState<string>()
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState(false)
  const img = useRef<HTMLImageElement | null>(null)

  useEffect(() => {
    let gone = false
    let created: string | undefined

    getPhotoUrl(photo.id, 'full').then(
      (u) => {
        if (!u) return setFailed(true)
        if (gone) return URL.revokeObjectURL(u)
        created = u
        setUrl(u)
      },
      () => setFailed(true),
    )

    return () => {
      gone = true
      if (created) release(created, img.current)
    }
  }, [photo.id])

  if (failed) return <p className={s.viewerFail}>這張照片讀不出來。</p>

  return (
    <>
      {!loaded && <span className={s.photoWait}><Spinner label="照片載入中" /></span>}
      {url && (
        <img
          ref={node => {
            if (node) {
              img.current = node
            }
          }}
          className={s.full}
          src={url}
          alt={photoAlt(photo)}
          onLoad={() => setLoaded(true)}
          onError={() => setFailed(true)}
          draggable={false}
        />
      )}
    </>
  )
}

function Caption({ photo, reload }: { photo: Photo; reload: () => Promise<void> }) {
  const save = useCallback(
    async (caption: string) => {
      await updatePhoto(photo.id, { caption })
      await reload()
    },
    [photo.id, reload],
  )

  const { text, status: state, change, flush } = useAutosave({ trip: photo.tripId, photo: photo.id }, photo.caption, { save, delayMs: CAPTION_DEBOUNCE_MS })

  return (
    <div className={s.captionField}>
      <label htmlFor={`caption-${photo.id}`}>照片說明</label>
      <textarea
        id={`caption-${photo.id}`}
        value={text}
        rows={2}
        maxLength={TEXT_LIMITS.caption}
        placeholder="寫一句話，記下這一刻"
        onChange={(e) => change(e.target.value)}
        onBlur={() => void flush()}
      />
      <span className={s.saveState} role="status">
        {state === 'saved' ? '已儲存' : state === 'error' ? '還沒存起來，請再試一次' : ''}
      </span>
    </div>
  )
}
