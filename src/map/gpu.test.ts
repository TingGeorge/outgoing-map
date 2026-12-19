import { afterEach, describe, expect, test, vi } from 'vitest'
import { flightGpu, waitForMapRelease } from './gpu'

function driver() {
  const gl = {
    SYNC_GPU_COMMANDS_COMPLETE: 37143,
    TIMEOUT_EXPIRED: 37147,
    isContextLost: () => false,
    fenceSync: vi.fn(() => ({})),
    clientWaitSync: vi.fn(() => 37147),
    deleteSync: vi.fn(),
    flush: vi.fn(),
  }
  return { gl, gpu: flightGpu(gl as unknown as WebGL2RenderingContext) }
}

describe('terrain rendering', () => {
  afterEach(() => vi.useRealTimers())

  test('polls one pending frame without waiting, and resumes when the GPU is ready', () => {
    const { gl, gpu } = driver()
    expect(gpu.busy()).toBe(false)
    gpu.submitted()
    gpu.submitted()
    expect(gl.fenceSync).toHaveBeenCalledTimes(1)
    expect(gpu.busy()).toBe(true)
    expect(gl.clientWaitSync).toHaveBeenCalledWith(expect.anything(), 0, 0)
    gl.clientWaitSync.mockReturnValue(37146)
    expect(gpu.busy()).toBe(false)
    expect(gl.deleteSync).toHaveBeenCalledTimes(1)
  })

  test('returns control to the journal before releasing a busy context exactly once', () => {
    vi.useFakeTimers()
    const { gl, gpu } = driver()
    const remove = vi.fn()
    gpu.submitted()
    gpu.dispose(remove)
    vi.advanceTimersByTime(200)
    expect(remove).not.toHaveBeenCalled()
    gl.clientWaitSync.mockReturnValue(37148)
    vi.advanceTimersByTime(10000)
    expect(remove).toHaveBeenCalledTimes(1)
    expect(gl.deleteSync).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  test('bounds both playback delay and cleanup if the graphics driver stops responding', () => {
    vi.useFakeTimers()
    const { gpu } = driver()
    gpu.submitted()
    vi.advanceTimersByTime(750)
    expect(gpu.busy()).toBe(false)
    const remove = vi.fn()
    gpu.dispose(remove)
    vi.advanceTimersByTime(4500)
    expect(remove).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  test('a new map can start once the detached map has released its context', async () => {
    vi.useFakeTimers()
    const { gpu, gl } = driver()
    const events: string[] = []
    gpu.dispose(() => events.push('removed'))
    const next = waitForMapRelease().then(() => events.push('opened'))
    await vi.advanceTimersByTimeAsync(200)
    expect(events).toEqual([])
    gl.isContextLost = () => true
    await vi.advanceTimersByTimeAsync(50)
    await next
    expect(events).toEqual(['removed', 'opened'])
  })

  test('releases without polling when there is no context or the context was lost', () => {
    const remove = vi.fn()
    flightGpu(null).dispose(remove)
    const { gl, gpu } = driver()
    gl.isContextLost = () => true
    gpu.dispose(remove)
    expect(remove).toHaveBeenCalledTimes(2)
    expect(gl.clientWaitSync).not.toHaveBeenCalled()
  })
})
