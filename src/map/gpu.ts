// Starting a second WebGL context while the first is draining can block the
// journal's main thread even when the old canvas is no longer in the DOM.
let released = Promise.resolve()

export function waitForMapRelease() {
  return released
}

// A zero-timeout fence poll never waits on the main thread. Slow GPUs can otherwise
// accumulate seconds of terrain draws, which the browser drains on context loss.
export function flightGpu(gl: WebGL2RenderingContext | null) {
  let pending: WebGLSync | null = null
  let submitted = 0

  function clear() {
    if (pending) gl?.deleteSync(pending)
    pending = null
  }

  return {
    submitted() {
      if (!gl || pending) return
      pending = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)
      submitted = performance.now()
    },

    busy() {
      if (!gl || !pending) return false
      // A broken driver must not stall the playback clock indefinitely.
      if (performance.now() - submitted < 750 && gl.clientWaitSync(pending, 0, 0) === gl.TIMEOUT_EXPIRED) return true
      clear()
      return false
    },

    dispose(remove: () => void) {
      clear()
      if (!gl || gl.isContextLost()) return remove()
      const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)
      if (!fence) return remove()
      gl.flush()

      // Let the journal paint first. Only poll while work is outstanding, with a hard
      // deadline so a lost device or a stalled driver can't retain the detached map.
      const start = performance.now()
      released = new Promise<void>((resolve) => {
        const check = () => {
          if (performance.now() - start < 4500 && !gl.isContextLost() && gl.clientWaitSync(fence, 0, 0) === gl.TIMEOUT_EXPIRED) {
            setTimeout(check, 50)
            return
          }
          try {
            gl.deleteSync(fence)
            remove()
          } finally {
            resolve()
          }
        }
        setTimeout(check, 50)
      })
    },
  }
}
