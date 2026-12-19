import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url'
import { waitForMapRelease } from './gpu'
import s from './map.module.css'

export type MapLibre = typeof import('maplibre-gl')

export const mapContainer = s.fill!

let loading: Promise<MapLibre> | null = null

export async function loadMapLibre(): Promise<MapLibre> {
  await waitForMapRelease()
  loading ??= Promise.all([import('maplibre-gl'), import('maplibre-gl/dist/maplibre-gl.css')])
    .then(([lib]) => {
      lib.setWorkerUrl(workerUrl)
      return lib
    })
    .catch((error: unknown) => {
      loading = null
      throw error
    })

  return loading
}
