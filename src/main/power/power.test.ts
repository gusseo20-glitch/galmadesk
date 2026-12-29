import { describe, expect, it, vi } from 'vitest'
import { PowerBlocker } from './index'

function fakeApi() {
  const started = new Set<number>()
  let next = 1
  return {
    started,
    start: vi.fn((_type: string) => { const id = next++; started.add(id); return id }),
    stop: vi.fn((id: number) => { started.delete(id) }),
    isStarted: vi.fn((id: number) => started.has(id))
  }
}

describe('PowerBlocker', () => {
  it('blocks display sleep once and releases it once', () => {
    const api = fakeApi()
    const power = new PowerBlocker(api)
    expect(power.blocking).toBe(false)
    power.set(true)
    power.set(true)
    expect(api.start).toHaveBeenCalledTimes(1)
    expect(api.start).toHaveBeenCalledWith('prevent-display-sleep')
    expect(power.blocking).toBe(true)
    power.set(false)
    power.set(false)
    expect(api.stop).toHaveBeenCalledTimes(1)
    expect(api.started.size).toBe(0)
    expect(power.blocking).toBe(false)
    power.set(true)
    expect(api.start).toHaveBeenCalledTimes(2)
  })

  it('a failing OS call is reported and leaves a consistent state', () => {
    const api = fakeApi()
    api.start.mockImplementationOnce(() => { throw new Error('no') })
    const onError = vi.fn()
    const power = new PowerBlocker(api, onError)
    power.set(true)
    expect(power.blocking).toBe(false)
    expect(onError).toHaveBeenCalledTimes(1)
    power.set(true)
    expect(power.blocking).toBe(true)
    api.stop.mockImplementationOnce(() => { throw new Error('no') })
    power.set(false)
    expect(power.blocking).toBe(false)
    expect(onError).toHaveBeenCalledTimes(2)
  })
})
