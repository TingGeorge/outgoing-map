export type UpdateCheck = 'ready' | 'current' | 'failed'

export const UPDATE_READY = 'app-update-ready'

let ready = false

export const isUpdateReady = () => ready

function markReady() {
  ready = true
  dispatchEvent(new Event(UPDATE_READY))
}

// iOS keeps a home screen app in memory for days, and only looks for a new version when the page loads.
export function watchForUpdates(): void {
  const sw = navigator.serviceWorker
  if (!sw) return

  let controlled = sw.controller !== null

  sw.addEventListener('controllerchange', () => {
    // The very first install takes control too, and nothing is newer than that.
    if (controlled) markReady()
    controlled = true
  })

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void checkForUpdate()
  })
}

export async function checkForUpdate(): Promise<UpdateCheck> {
  if (ready) return 'ready'

  try {
    const registration = await navigator.serviceWorker?.getRegistration()
    if (!registration) return 'failed'

    await registration.update()

    const next = registration.installing ?? registration.waiting
    if (next && (await settled(next)) === 'redundant') return 'failed'
    if (next) markReady()

    return isUpdateReady() ? 'ready' : 'current'
  } catch {
    return 'failed'
  }
}

function settled(worker: ServiceWorker): Promise<ServiceWorkerState> {
  return new Promise((resolve) => {
    const look = () => {
      if (worker.state === 'activated' || worker.state === 'redundant') resolve(worker.state)
    }

    worker.addEventListener('statechange', look)
    look()
  })
}
