import { openDB } from 'idb'
import type { DBSchema, IDBPDatabase, IDBPTransaction, StoreNames } from 'idb'
import { buildRoute, exifTimeToEpoch, placePhotos, routeStats } from '../core'
import type {
  AddPhotosResult,
  EpochMs,
  Id,
  Photo,
  PhotoGps,
  PhotoImportFailure,
  PhotoPatch,
  PhotoSize,
  TrackPoint,
  Trip,
  TripPatch,
} from '../types'
import { renderImage } from './image'

const DB_NAME = 'hiking-memories'
const DB_VERSION = 6

const EXPORT_FORMAT = 'hiking-memories-trip'
const EXPORT_VERSION = 1

const MSG = {
  noTrip: '找不到這篇回憶',
  noPhoto: '找不到這張照片',
  coverNotInTrip: '封面照片不在這篇回憶裡',
  full: '裝置的儲存空間不足，請刪除一些照片或回憶後再試',
  otherTab: '登山回憶已在另一個分頁更新，請重新整理這個頁面',
  db: '無法存取裝置上的資料，請重新整理頁面後再試',
  notArchive: '這個檔案不是登山回憶的匯出檔',
  newer: '這個匯出檔來自較新版本的登山回憶，請先更新 App',
  incomplete: '匯出檔不完整，缺少照片',
  badPhoto: '匯出檔裡有照片無法讀取',
  code: 'App 的一部分沒有下載成功，請連上網路後重新載入',
  tooBig: '這個匯出檔太大，無法匯入',
  packTooBig: '全部回憶加起來超過 4 GB，沒辦法放進同一個檔案，請改成一篇一篇匯出。',
  repacked: '這個打包檔被重新壓縮過。請先解開，再一次選取裡面全部的 .hiking.zip 檔。',
}

export const TEXT_LIMITS = { title: 80, diary: 100_000, caption: 2_000, fileName: 255 }

// Sent on window when a background import adds a trip, so an open list can read it again.
export const TRIPS_CHANGED = 'trips-changed'

export const IMPORT_LIMITS = {
  archiveBytes: 768 * 1024 * 1024,
  entries: 2_001,
  entryBytes: 64 * 1024 * 1024,
  totalBytes: 1024 * 1024 * 1024,
  trackPoints: 500_000,
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '')
}

const cleanTitle = (title: string) => clip(title.trim(), TEXT_LIMITS.title)

function lazyLib<T>(load: () => Promise<T>): () => Promise<T> {
  return () =>
    load().catch((e: unknown) => {
      throw new Error(MSG.code, { cause: e })
    })
}

const loadExifr = lazyLib(() => import('exifr').then((m) => m.default))
const loadZip = lazyLib(() => import('fflate'))

export const PHOTO_FAILURE = {
  duplicate: '這張照片已經加入過了',
  heic: '這個瀏覽器無法開啟 HEIC 照片，請改用 JPEG',
  notImage: '這不是照片檔',
  unreadable: '照片無法讀取，檔案可能已損毀',
}

interface PhotoRecord extends Photo {
  sourceKey: string
}

interface BlobRecord {
  photoId: Id
  size: PhotoSize
  type: string
  bytes: ArrayBuffer
}

interface Schema extends DBSchema {
  trips: { key: Id; value: Trip }
  tracks: { key: Id; value: { tripId: Id; points: TrackPoint[] } }
  photos: { key: Id; value: PhotoRecord; indexes: { tripId: Id; source: [Id, string] } }
  blobs: { key: [Id, PhotoSize]; value: BlobRecord }
}

type Store = StoreNames<Schema>
type Tx = IDBPTransaction<Schema, Store[], 'readwrite' | 'readonly'>
type WriteTx = IDBPTransaction<Schema, Store[], 'readwrite'>

const ALL: Store[] = ['trips', 'tracks', 'photos', 'blobs']

let connection: Promise<IDBPDatabase<Schema>> | null = null

function db(): Promise<IDBPDatabase<Schema>> {
  connection ??= openDB<Schema>(DB_NAME, DB_VERSION, {
    upgrade(db, oldVersion, _newVersion, tx) {
      if (oldVersion < 1) {
        db.createObjectStore('trips', { keyPath: 'id' })
        db.createObjectStore('tracks', { keyPath: 'tripId' })

        const photos = db.createObjectStore('photos', { keyPath: 'id' })
        photos.createIndex('tripId', 'tripId')
        photos.createIndex('source', ['tripId', 'sourceKey'])

        db.createObjectStore('blobs', { keyPath: ['photoId', 'size'] })
      }

      if (oldVersion >= 1 && oldVersion < DB_VERSION) {
        const write = tx as unknown as WriteTx
        void write.objectStore('trips').getAllKeys().then(async (ids) => {
          for (const id of ids) await refresh(write, id, false).catch((e: unknown) => console.warn('could not recompute trip', id, e))
        })
      }
    },

    blocking(_current, _next, event) {
      ;(event.target as IDBDatabase).close()
      connection = null
    },

    terminated() {
      connection = null
    },
  }).catch((e) => {
    connection = null
    throw e
  })

  return connection
}

function toError(e: unknown): Error {
  const name = (e as { name?: unknown } | null)?.name

  if (name === 'QuotaExceededError') return new Error(MSG.full, { cause: e })
  if (name === 'VersionError') return new Error(MSG.otherTab, { cause: e })
  if (e instanceof Error && e.constructor === Error) return e

  return new Error(MSG.db, { cause: e })
}

async function run<T>(mode: 'readonly', stores: Store[], fn: (tx: Tx) => Promise<T>): Promise<T>
async function run<T>(mode: 'readwrite', stores: Store[], fn: (tx: WriteTx) => Promise<T>): Promise<T>
async function run<T>(mode: IDBTransactionMode, stores: Store[], fn: (tx: WriteTx) => Promise<T>): Promise<T> {
  let tx: WriteTx | undefined

  try {
    tx = (await db()).transaction(stores, mode as 'readwrite')
    tx.done.catch(() => {})

    const result = await fn(tx)
    await tx.done
    return result
  } catch (e) {
    const cause = tx?.error ?? e

    try {
      tx?.abort()
    } catch {}

    throw toError(cause)
  }
}

function publicPhoto({ sourceKey: _, ...photo }: PhotoRecord): Photo {
  return photo
}

const byName = new Intl.Collator('zh-TW', { numeric: true })

function byTime(a: PhotoRecord, b: PhotoRecord): number {
  if (a.takenAt !== b.takenAt) {
    if (a.takenAt === null) return 1
    if (b.takenAt === null) return -1
    return a.takenAt - b.takenAt
  }

  return byName.compare(a.fileName, b.fileName) || (a.sourceKey ?? a.id).localeCompare(b.sourceKey ?? b.id)
}

async function refresh(tx: WriteTx, tripId: Id, touch = true): Promise<Trip> {
  const trip = await tx.objectStore('trips').get(tripId)
  if (!trip) throw new Error(MSG.noTrip)

  const track = (await tx.objectStore('tracks').get(tripId))?.points ?? null
  const photos = (await tx.objectStore('photos').index('tripId').getAll(tripId)).sort(byTime)

  const route = buildRoute(track, photos)
  const placements = placePhotos(photos, route)

  // ponytail: each addPhotos file still re-reads and re-places the whole trip (O(N) per photo, ~12 ms at 200 photos); only changed placements are written. Batch-level refresh is the upgrade if trips reach thousands of photos.
  for (const [i, p] of photos.entries()) {
    const placement = placements[i]!
    if (JSON.stringify(placement) !== JSON.stringify(p.placement)) await tx.objectStore('photos').put({ ...p, placement })
  }

  const times = photos.flatMap((p) => (p.takenAt === null ? [] : [p.takenAt]))
  const keepCover = photos.some((p) => p.id === trip.coverPhotoId)

  const next: Trip = {
    ...trip,
    hasTrack: track !== null,
    stats: route.points.length > 0 ? routeStats(route) : null,
    startAt: route.source === 'photos' ? times[0] ?? null : route.startAt ?? times[0] ?? null,
    endAt: route.source === 'photos' ? times.at(-1) ?? null : route.endAt ?? times.at(-1) ?? null,
    photoCount: photos.length,
    coverPhotoId: keepCover ? trip.coverPhotoId : (photos[0]?.id ?? null),
    updatedAt: touch ? Date.now() : trip.updatedAt,
  }

  await tx.objectStore('trips').put(next)
  return next
}

export async function listTrips(): Promise<Trip[]> {
  const trips = await run('readonly', ['trips'], (tx) => tx.objectStore('trips').getAll())
  const date = (t: Trip) => t.startAt ?? t.createdAt

  return trips.sort((a, b) => date(b) - date(a) || b.createdAt - a.createdAt)
}

export function getTrip(id: Id): Promise<Trip | undefined> {
  return run('readonly', ['trips'], (tx) => tx.objectStore('trips').get(id))
}

export async function createTrip(input: { title: string; diary?: string }): Promise<Trip> {
  const now = Date.now()

  const trip: Trip = {
    id: crypto.randomUUID(),
    title: cleanTitle(input.title),
    startAt: null,
    endAt: null,
    diary: clip(input.diary ?? '', TEXT_LIMITS.diary),
    hasTrack: false,
    stats: null,
    coverPhotoId: null,
    photoCount: 0,
    createdAt: now,
    updatedAt: now,
  }

  await run('readwrite', ['trips'], (tx) => tx.objectStore('trips').add(trip))
  return trip
}

export function updateTrip(id: Id, patch: TripPatch): Promise<Trip> {
  return run('readwrite', ['trips', 'photos'], async (tx) => {
    const trip = await tx.objectStore('trips').get(id)
    if (!trip) throw new Error(MSG.noTrip)

    if (patch.coverPhotoId) {
      const cover = await tx.objectStore('photos').get(patch.coverPhotoId)
      if (cover?.tripId !== id) throw new Error(MSG.coverNotInTrip)
    }

    const next: Trip = {
      ...trip,
      ...(patch.title !== undefined && { title: cleanTitle(patch.title) }),
      ...(patch.diary !== undefined && { diary: clip(patch.diary, TEXT_LIMITS.diary) }),
      ...(patch.coverPhotoId !== undefined && { coverPhotoId: patch.coverPhotoId }),
      updatedAt: Date.now(),
    }

    await tx.objectStore('trips').put(next)
    return next
  })
}

export function deleteTrip(id: Id): Promise<void> {
  return run('readwrite', ALL, async (tx) => {
    const photoIds = await tx.objectStore('photos').index('tripId').getAllKeys(id)

    await tx.objectStore('trips').delete(id)
    await tx.objectStore('tracks').delete(id)
    for (const photoId of photoIds) await deletePhotoRecords(tx, photoId)
  })
}

async function deletePhotoRecords(tx: WriteTx, photoId: Id) {
  await tx.objectStore('photos').delete(photoId)
  await tx.objectStore('blobs').delete([photoId, 'full'])
  await tx.objectStore('blobs').delete([photoId, 'thumb'])
}

export function saveTrack(tripId: Id, points: TrackPoint[]): Promise<Trip> {
  return run('readwrite', ['trips', 'tracks', 'photos'], async (tx) => {
    if (points.length > 0) await tx.objectStore('tracks').put({ tripId, points })
    else await tx.objectStore('tracks').delete(tripId)

    return refresh(tx, tripId)
  })
}

export async function getTrack(tripId: Id): Promise<TrackPoint[] | null> {
  const track = await run('readonly', ['tracks'], (tx) => tx.objectStore('tracks').get(tripId))
  return track?.points ?? null
}

interface ExifInfo {
  takenAt: EpochMs | null
  gps: PhotoGps | null
  orientation: number
}

type RawExif = Partial<Record<string, unknown>>

export function captureTime(tags: RawExif): EpochMs | null {
  const text = (v: unknown) => typeof v === 'string' ? v : null
  const taken = text(tags.DateTimeOriginal)
  return taken ? exifTimeToEpoch(taken, text(tags.OffsetTimeOriginal), text(tags.SubSecTimeOriginal)) : null
}

async function readExif(exifr: Awaited<ReturnType<typeof loadExifr>>, bytes: ArrayBuffer): Promise<ExifInfo> {
  const tags: RawExif = await exifr
    .parse(bytes, { reviveValues: false, translateValues: false, tiff: true, exif: true, gps: true })
    .catch(() => undefined) ?? {}

  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)

  const takenAt = captureTime(tags)

  const lat = num(tags.latitude)
  const lon = num(tags.longitude)
  const validFix = lat !== null && lon !== null && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && !(lat === 0 && lon === 0)

  const altitude = num(tags.GPSAltitude)
  const ref = tags.GPSAltitudeRef
  const belowSea = (ArrayBuffer.isView(ref) ? (ref as Uint8Array)[0] : ref) === 1

  const gps: PhotoGps | null = validFix
    ? { lat, lon, ele: altitude === null ? null : belowSea ? -altitude : altitude, heading: num(tags.GPSImgDirection) }
    : null

  return { takenAt, gps, orientation: num(tags.Orientation) ?? 1 }
}

async function sourceKeyOf(bytes: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('')
}

const HEIF_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'msf1', 'avif'])

export type ImageKind = 'jpeg' | 'png' | 'gif' | 'webp' | 'tiff' | 'heif'

export function sniffImage(bytes: ArrayBuffer | Uint8Array): ImageKind | null {
  const b = (bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)).subarray(0, 16)
  const ascii = (from: number, to: number) => String.fromCharCode(...b.subarray(from, to))

  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg'
  if (ascii(0, 8) === '\x89PNG\r\n\x1a\n') return 'png'
  if (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a') return 'gif'
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp'
  if (ascii(0, 4) === 'II*\0' || ascii(0, 4) === 'MM\0*') return 'tiff'
  if (ascii(4, 8) === 'ftyp' && HEIF_BRANDS.has(ascii(8, 12))) return 'heif'
  return null
}

async function toRecord(blob: Blob): Promise<Omit<BlobRecord, 'photoId' | 'size'>> {
  return { type: blob.type || 'image/jpeg', bytes: await blob.arrayBuffer() }
}

function isDuplicate(tx: Tx, tripId: Id, sourceKey: string): Promise<boolean> {
  return tx.objectStore('photos').index('source').count([tripId, sourceKey]).then((n) => n > 0)
}

let unloading = false

addEventListener('pagehide', () => (unloading = true))
addEventListener('pageshow', () => (unloading = false))

function quietOnUnload<T>(work: Promise<T>): Promise<T> {
  return work.catch((e: unknown) => {
    if (e instanceof Error && e.constructor === Error) throw e

    return new Promise<T>((_, reject) => {
      if (!unloading) setTimeout(() => !unloading && reject(e), 500)
    })
  })
}

export function addPhotos(tripId: Id, files: File[], onProgress?: (done: number, total: number) => void): Promise<AddPhotosResult> {
  return quietOnUnload(addEachPhoto(tripId, files, onProgress))
}

async function addEachPhoto(
  tripId: Id,
  files: File[],
  onProgress?: (done: number, total: number) => void,
): Promise<AddPhotosResult> {
  if (!(await getTrip(tripId))) throw new Error(MSG.noTrip)

  const exifr = await loadExifr()
  const addedIds: Id[] = []
  const failed: PhotoImportFailure[] = []

  for (const [i, file] of files.entries()) {
    const fail = (reason: string) => failed.push({ fileName: file.name, reason })

    const bytes = await file.arrayBuffer().catch(() => null)
    const kind = bytes && sniffImage(bytes)
    const sourceKey = kind && (await sourceKeyOf(bytes!))

    if (!bytes) {
      fail(PHOTO_FAILURE.unreadable)
    } else if (!kind || !sourceKey) {
      fail(PHOTO_FAILURE.notImage)
    } else if (await run('readonly', ['photos'], (tx) => isDuplicate(tx, tripId, sourceKey))) {
      fail(PHOTO_FAILURE.duplicate)
    } else {
      const exif = await readExif(exifr, bytes)
      const rendered = await renderImage(file, exif.orientation, true, kind === 'jpeg').catch(() => null)

      if (!rendered) {
        fail(kind === 'heif' ? PHOTO_FAILURE.heic : PHOTO_FAILURE.unreadable)
      } else {
        const id = crypto.randomUUID()
        const full = await toRecord(rendered.full!)
        const thumb = await toRecord(rendered.thumb)

        const added = await run('readwrite', ['trips', 'tracks', 'photos', 'blobs'], async (tx) => {
          if (await isDuplicate(tx, tripId, sourceKey)) return false

          await tx.objectStore('photos').add({
            id,
            tripId,
            fileName: clip(file.name, TEXT_LIMITS.fileName),
            takenAt: exif.takenAt,
            gps: exif.gps,
            caption: '',
            width: rendered.width,
            height: rendered.height,
            placement: { source: 'none' },
            sourceKey,
          })

          await tx.objectStore('blobs').add({ photoId: id, size: 'full', ...full })
          await tx.objectStore('blobs').add({ photoId: id, size: 'thumb', ...thumb })

          await refresh(tx, tripId)
          return true
        })

        if (added) addedIds.push(id)
        else fail(PHOTO_FAILURE.duplicate)
      }
    }

    onProgress?.(i + 1, files.length)
  }

  const photos = await listPhotos(tripId)
  return { added: photos.filter((p) => addedIds.includes(p.id)), failed }
}

export async function listPhotos(tripId: Id): Promise<Photo[]> {
  const photos = await run('readonly', ['photos'], (tx) => tx.objectStore('photos').index('tripId').getAll(tripId))
  return photos.sort(byTime).map(publicPhoto)
}

export function updatePhoto(id: Id, patch: PhotoPatch): Promise<Photo> {
  return run('readwrite', ['photos'], async (tx) => {
    const photo = await tx.objectStore('photos').get(id)
    if (!photo) throw new Error(MSG.noPhoto)

    const next = { ...photo, ...(patch.caption !== undefined && { caption: clip(patch.caption, TEXT_LIMITS.caption) }) }
    await tx.objectStore('photos').put(next)
    return publicPhoto(next)
  })
}

export function deletePhoto(id: Id): Promise<void> {
  return run('readwrite', ALL, async (tx) => {
    const photo = await tx.objectStore('photos').get(id)
    if (!photo) return

    await deletePhotoRecords(tx, id)
    await refresh(tx, photo.tripId)
  })
}

export async function getPhotoBlob(id: Id, size: PhotoSize): Promise<Blob | undefined> {
  const record = await run('readonly', ['blobs'], (tx) => tx.objectStore('blobs').get([id, size]))
  return record && new Blob([record.bytes], { type: record.type })
}

export async function getPhotoUrl(id: Id, size: PhotoSize): Promise<string | undefined> {
  const blob = await getPhotoBlob(id, size)
  return blob && URL.createObjectURL(blob)
}

interface Manifest {
  format: typeof EXPORT_FORMAT
  version: number
  exportedAt: EpochMs
  trip: Trip
  track: TrackPoint[] | null
  photos: (PhotoRecord & { file: string })[]
}

export async function exportTrip(id: Id): Promise<Blob> {
  const { strToU8, Zip, ZipDeflate, ZipPassThrough } = await loadZip()
  return run('readonly', ALL, async (tx) => {
    const trip = await tx.objectStore('trips').get(id)
    if (!trip) throw new Error(MSG.noTrip)

    const track = (await tx.objectStore('tracks').get(id))?.points ?? null
    const photos = (await tx.objectStore('photos').index('tripId').getAll(id)).sort(byTime)
    const tooBig = () => { throw new Error('這篇回憶超過備份的匯入上限，請分成較小的回憶再匯出。') }
    if (photos.length >= IMPORT_LIMITS.entries || (track?.length ?? 0) > IMPORT_LIMITS.trackPoints) tooBig()

    // Pass JPEGs straight through as Blob parts instead of keeping all photos plus a second ZIP buffer.
    const chunks: Blob[] = []
    let size = 0
    const zip = new Zip((err, bytes) => {
      if (err) throw err
      size += bytes.byteLength
      if (size > IMPORT_LIMITS.archiveBytes) tooBig()
      chunks.push(new Blob([bytes]))
    })

    const manifest: Manifest = {
      format: EXPORT_FORMAT,
      version: EXPORT_VERSION,
      exportedAt: Date.now(),
      trip,
      track,
      photos: photos.map((p) => ({ ...p, file: `photos/${p.id}.jpg` })),
    }

    const data = strToU8(JSON.stringify(manifest))
    if (data.length > IMPORT_LIMITS.entryBytes) tooBig()
    const entry = new ZipDeflate('manifest.json')
    zip.add(entry)
    entry.push(data, true)
    for (const photo of manifest.photos) {
      const blob = await tx.objectStore('blobs').get([photo.id, 'full'])
      if (!blob) throw new Error(`${MSG.incomplete} ${photo.fileName}`)
      if (blob.bytes.byteLength > IMPORT_LIMITS.entryBytes) tooBig()
      const file = new ZipPassThrough(photo.file)
      zip.add(file)
      file.push(new Uint8Array(blob.bytes), true)
    }
    zip.end()
    return new Blob(chunks, { type: 'application/zip' })
  })
}

export interface TripFailure {
  name: string
  reason: string
}

const TRIP_FILE = '.hiking.zip'
const PACK_CHUNK = 8 * 1024 * 1024

// The sizes and positions in a zip are 32-bit numbers.
const PACK_BYTES = 0xffffffff

export async function packTrips(
  nameOf: (trip: Trip) => string,
  onProgress?: (done: number, total: number) => void,
): Promise<{ blob: Blob; packed: number; failed: TripFailure[] }> {
  const { Zip, ZipPassThrough } = await loadZip()
  const trips = await listTrips()
  const failed: TripFailure[] = []

  const chunks: Blob[] = []
  let size = 0
  const zip = new Zip((err, bytes) => {
    if (err) throw err
    size += bytes.byteLength
    if (size > PACK_BYTES) throw new Error(MSG.packTooBig)
    chunks.push(new Blob([bytes]))
  })

  onProgress?.(0, trips.length)

  for (const [i, trip] of trips.entries()) {
    let archive: Blob | null = null

    try {
      archive = await exportTrip(trip.id)
    } catch (e) {
      failed.push({ name: trip.title, reason: toError(e).message })
    }

    if (archive) {
      // Stored as it is, so an import can cut one trip out of the file without reading the rest into memory.
      const entry = new ZipPassThrough(`${String(i + 1).padStart(3, '0')}-${nameOf(trip)}`)
      zip.add(entry)

      for (let at = 0; at < archive.size; at += PACK_CHUNK) {
        const bytes = await archive.slice(at, at + PACK_CHUNK).arrayBuffer()
        entry.push(new Uint8Array(bytes), at + PACK_CHUNK >= archive.size)
      }
    }

    onProgress?.(i + 1, trips.length)
  }

  zip.end()
  return { blob: new Blob(chunks, { type: 'application/zip' }), packed: trips.length - failed.length, failed }
}

interface ImportedPhoto {
  id: string
  file: string
  fileName: string
  takenAt: EpochMs | null
  gps: PhotoGps | null
  caption: string
  sourceKey: string | null
}

interface Imported {
  createdAt: EpochMs | null
  title: string
  diary: string
  coverPhotoId: string | null
  track: TrackPoint[] | null
  photos: ImportedPhoto[]
}

type Json = Record<string, unknown>

const PHOTO_ENTRY = /^photos\/[A-Za-z0-9-]{1,64}\.jpg$/

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const isNumberOrNull = (v: unknown): v is number | null => v === null || isNumber(v)
const isDateOrNull = (v: unknown): v is number | null => v === null || (isNumber(v) && Number.isFinite(new Date(v).getTime()))
const isLatLon = (v: Json) => isNumber(v.lat) && isNumber(v.lon) && Math.abs(v.lat) <= 90 && Math.abs(v.lon) <= 180

function notArchive(): never {
  throw new Error(MSG.notArchive)
}

function readPoint(v: unknown): TrackPoint {
  if (!isObject(v) || !isLatLon(v) || !isNumberOrNull(v.ele) || !isDateOrNull(v.time)) notArchive()
  const point = { lat: v.lat as number, lon: v.lon as number, ele: v.ele, time: v.time }
  if (v.segment === undefined) return point
  if (typeof v.segment !== 'number' || !Number.isSafeInteger(v.segment) || v.segment < 0) notArchive()
  return { ...point, segment: v.segment }
}

function readGps(v: unknown): PhotoGps | null {
  if (v === null) return null
  if (!isObject(v) || !isLatLon(v) || !isNumberOrNull(v.ele) || !isNumberOrNull(v.heading)) notArchive()
  return { lat: v.lat as number, lon: v.lon as number, ele: v.ele, heading: v.heading }
}

function readPhoto(v: unknown): ImportedPhoto {
  if (!isObject(v)) notArchive()

  const { id, file, fileName, takenAt, caption, sourceKey } = v
  const strings = typeof id === 'string' && typeof fileName === 'string' && typeof caption === 'string'

  if (!strings || typeof file !== 'string' || !PHOTO_ENTRY.test(file) || !isDateOrNull(takenAt)) notArchive()
  if (sourceKey !== undefined && typeof sourceKey !== 'string') notArchive()

  return {
    id,
    file,
    fileName: clip(fileName, TEXT_LIMITS.fileName),
    takenAt,
    gps: readGps(v.gps),
    caption: clip(caption, TEXT_LIMITS.caption),
    sourceKey: sourceKey ? clip(sourceKey, 128) : null,
  }
}

function readManifest(raw: Uint8Array | undefined, strFromU8: (data: Uint8Array) => string): Imported {
  if (!raw) notArchive()

  let m: unknown

  try {
    m = JSON.parse(strFromU8(raw))
  } catch {
    notArchive()
  }

  if (!isObject(m) || m.format !== EXPORT_FORMAT || !isNumber(m.version)) notArchive()
  if (m.version > EXPORT_VERSION) throw new Error(MSG.newer)

  const { trip, track, photos } = m

  if (!isObject(trip) || typeof trip.title !== 'string' || typeof trip.diary !== 'string') notArchive()
  if (trip.coverPhotoId !== undefined && trip.coverPhotoId !== null && typeof trip.coverPhotoId !== 'string') notArchive()
  if (track !== null && !(Array.isArray(track) && track.length <= IMPORT_LIMITS.trackPoints)) notArchive()
  if (!Array.isArray(photos) || photos.length >= IMPORT_LIMITS.entries) notArchive()

  const read = photos.map(readPhoto)
  if (new Set(read.map((p) => p.file)).size !== read.length) notArchive()

  return {
    createdAt: isDateOrNull(trip.createdAt) ? trip.createdAt : null,
    title: cleanTitle(trip.title),
    diary: clip(trip.diary, TEXT_LIMITS.diary),
    coverPhotoId: trip.coverPhotoId ?? null,
    track: track === null ? null : track.map(readPoint),
    photos: read,
  }
}

// ponytail: one push can inflate up to ~1032x its chunk (~16 MB) before the byte counter sees it; a smaller chunk tightens that at the cost of per-push overhead.
const INFLATE_CHUNK = 16 * 1024

interface ZipRecord {
  name: string
  method: number
  size: number
  originalSize: number
  header: number
}

interface ZipEntry extends Omit<ZipRecord, 'header'> {
  start: number
}

const STORED = 0
const DEFLATED = 8

const wanted = (name: string) => name === 'manifest.json' || PHOTO_ENTRY.test(name)

function unzipLimited(zip: Awaited<ReturnType<typeof loadZip>>, bytes: Uint8Array): Record<string, Uint8Array<ArrayBuffer>> {
  const out: Record<string, Uint8Array<ArrayBuffer>> = {}

  try {
    for (const entry of readZipDirectory(bytes)) {
      const packed = bytes.subarray(entry.start, entry.start + entry.size)
      if (packed.length !== entry.size) notArchive()

      if (entry.method === STORED) out[entry.name] = packed.slice()
      else if (entry.method === DEFLATED) out[entry.name] = inflateLimited(zip, packed, entry.originalSize)
      else notArchive()
    }
  } catch (e) {
    if (e instanceof Error && e.message === MSG.tooBig) throw e
    notArchive()
  }

  return out
}

// Our export leaves sizes out of the header in front of each photo, so a reader that walks the file has to guess where
// a photo ends by looking for a zip signature, and photo bytes can contain one. The directory at the end has the sizes.
function readZipDirectory(bytes: Uint8Array): ZipEntry[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const { count, start: directory } = readZipEnd(bytes)
  if (count > IMPORT_LIMITS.entries) throw new Error(MSG.tooBig)

  const entries: ZipEntry[] = []
  let total = 0

  for (const { name, method, size, originalSize, header } of readZipRecords(bytes, directory, count)) {
    if (!wanted(name)) continue

    const larger = Math.max(size, originalSize)
    total += larger
    if (larger > IMPORT_LIMITS.entryBytes || total > IMPORT_LIMITS.totalBytes) throw new Error(MSG.tooBig)

    if (view.getUint32(header, true) !== 0x04034b50) notArchive()
    const start = header + 30 + view.getUint16(header + 26, true) + view.getUint16(header + 28, true)
    entries.push({ name, method, size, originalSize, start })
  }

  return entries
}

// The closing record is 22 bytes, plus a comment of at most 65,535.
const ZIP_END_BYTES = 22 + 0xffff

function readZipEnd(bytes: Uint8Array): { count: number; start: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const earliest = Math.max(0, bytes.length - ZIP_END_BYTES)

  let end = bytes.length - 22
  while (end >= earliest && view.getUint32(end, true) !== 0x06054b50) end--
  if (end < earliest) notArchive()

  return { count: view.getUint16(end + 10, true), start: view.getUint32(end + 16, true) }
}

function* readZipRecords(bytes: Uint8Array, start: number, count: number): Generator<ZipRecord> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let at = start

  for (let i = 0; i < count; i++) {
    if (view.getUint32(at, true) !== 0x02014b50) notArchive()

    const nameLength = view.getUint16(at + 28, true)

    yield {
      name: new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength)),
      method: view.getUint16(at + 10, true),
      size: view.getUint32(at + 20, true),
      originalSize: view.getUint32(at + 24, true),
      header: view.getUint32(at + 42, true),
    }

    at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true)
  }
}

function inflateLimited(zip: Awaited<ReturnType<typeof loadZip>>, packed: Uint8Array, limit: number): Uint8Array<ArrayBuffer> {
  const chunks: Uint8Array[] = []
  let size = 0

  const inflate = new zip.Inflate((data) => {
    size += data.length
    if (size > limit) throw new Error(MSG.tooBig)
    chunks.push(data)
  })

  for (let at = 0; at < packed.length; at += INFLATE_CHUNK) {
    inflate.push(packed.subarray(at, at + INFLATE_CHUNK), at + INFLATE_CHUNK >= packed.length)
  }

  const joined = new Uint8Array(size)
  let at = 0
  for (const chunk of chunks) {
    joined.set(chunk, at)
    at += chunk.length
  }
  return joined
}

let imports = 0

export const isImporting = () => imports > 0

export async function importTrip(file: Blob): Promise<Trip> {
  imports++

  try {
    const archive = await quietOnUnload(readArchive(file))
    return await quietOnUnload(saveArchive(archive))
  } finally {
    imports--
  }
}

export interface ImportResult {
  imported: number
  existing: number
  failed: TripFailure[]
}

// Takes packs, exports of single trips, or both. Trips that were here before are skipped, and keep what was written here.
export async function importTrips(
  files: File[],
  onProgress?: (done: number, total: number) => void,
): Promise<ImportResult> {
  imports++

  try {
    // An import gives a new id but keeps the creation time, so that is what tells whether a trip is already here.
    const here = new Set((await listTrips()).map((trip) => trip.createdAt))
    const result: ImportResult = { imported: 0, existing: 0, failed: [] }

    const trips: File[] = []
    for (const file of files) {
      try {
        trips.push(...(await unpackTrips(file)))
      } catch (e) {
        result.failed.push({ name: file.name, reason: toError(e).message })
      }
    }

    onProgress?.(0, trips.length)

    for (const [i, file] of trips.entries()) {
      try {
        const archive = await quietOnUnload(readArchive(file))
        const { createdAt } = archive.manifest

        if (createdAt !== null && here.has(createdAt)) {
          result.existing++
        } else {
          await quietOnUnload(saveArchive(archive))
          result.imported++
        }
      } catch (e) {
        result.failed.push({ name: file.name, reason: toError(e).message })
      }

      onProgress?.(i + 1, trips.length)
    }

    return result
  } finally {
    imports--
  }
}

// The trips inside a file from packTrips, or the file itself when it is the export of a single trip.
export async function unpackTrips(file: File): Promise<File[]> {
  const bytesFrom = async (start: number, end?: number) => new Uint8Array(await file.slice(start, end).arrayBuffer())

  try {
    const { count, start } = readZipEnd(await bytesFrom(Math.max(0, file.size - ZIP_END_BYTES)))
    const records = [...readZipRecords(await bytesFrom(start), 0, count)]
    const trips = records.filter((r) => r.name.endsWith(TRIP_FILE) && !r.name.startsWith('__MACOSX/'))
    if (trips.length === 0) return [file]

    if (trips.some((r) => r.method !== STORED)) throw new Error(MSG.repacked)

    return await Promise.all(
      trips.map(async ({ name, header, size }) => {
        const local = new DataView((await bytesFrom(header, header + 30)).buffer)
        const from = header + 30 + local.getUint16(26, true) + local.getUint16(28, true)

        return new File([file.slice(from, from + size)], name.split('/').at(-1)!)
      }),
    )
  } catch (e) {
    if (e instanceof Error && e.message === MSG.repacked) throw e
    notArchive()
  }
}

interface Archive {
  manifest: Imported
  entries: Record<string, Uint8Array<ArrayBuffer>>
}

async function readArchive(file: Blob): Promise<Archive> {
  const zip = await loadZip()
  if (file.size > IMPORT_LIMITS.archiveBytes) throw new Error(MSG.tooBig)

  const entries = unzipLimited(zip, new Uint8Array(await file.arrayBuffer()))
  return { manifest: readManifest(entries['manifest.json'], zip.strFromU8), entries }
}

async function saveArchive({ manifest: m, entries }: Archive): Promise<Trip> {
  const now = Date.now()
  const tripId = crypto.randomUUID()

  const photos: { record: PhotoRecord; full: BlobRecord; thumb: BlobRecord }[] = []

  for (const p of m.photos) {
    const bytes = entries[p.file]
    if (!bytes) throw new Error(`${MSG.incomplete} ${p.fileName}`)
    if (sniffImage(bytes) !== 'jpeg') throw new Error(MSG.badPhoto)

    const full = new Blob([bytes], { type: 'image/jpeg' })
    const rendered = await renderImage(full, 1, false).catch(() => {
      throw new Error(MSG.badPhoto)
    })

    const id = crypto.randomUUID()

    photos.push({
      record: {
        id,
        tripId,
        fileName: p.fileName,
        takenAt: p.takenAt,
        gps: p.gps,
        caption: p.caption,
        width: rendered.width,
        height: rendered.height,
        placement: { source: 'none' },
        sourceKey: p.sourceKey ?? p.id,
      },
      full: { photoId: id, size: 'full', type: 'image/jpeg', bytes: bytes.buffer },
      thumb: { photoId: id, size: 'thumb', ...(await toRecord(rendered.thumb)) },
    })
  }

  const cover = m.photos.findIndex((p) => p.id === m.coverPhotoId)

  const trip: Trip = {
    id: tripId,
    title: m.title,
    diary: m.diary,
    startAt: null,
    endAt: null,
    hasTrack: false,
    stats: null,
    coverPhotoId: photos[cover]?.record.id ?? null,
    photoCount: 0,
    createdAt: m.createdAt ?? now,
    updatedAt: now,
  }

  return run('readwrite', ALL, async (tx) => {
    await tx.objectStore('trips').add(trip)
    if (m.track?.length) await tx.objectStore('tracks').add({ tripId, points: m.track })

    for (const p of photos) {
      await tx.objectStore('photos').add(p.record)
      await tx.objectStore('blobs').add(p.full)
      await tx.objectStore('blobs').add(p.thumb)
    }

    return refresh(tx, tripId)
  })
}
