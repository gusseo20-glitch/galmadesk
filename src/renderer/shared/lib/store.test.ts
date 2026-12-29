import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLifecycle, createStore } from './store'

describe('createStore', () => {
  it('notifies subscribers on change and not when the value is the same', () => {
    const store = createStore({ n: 1 })
    const seen: number[] = []
    const off = store.subscribe(() => seen.push(store.getState().n))
    store.setState({ n: 2 })
    store.setState((previous) => ({ n: previous.n + 1 }))
    store.setState((previous) => previous)
    expect(seen).toEqual([2, 3])
    off()
    store.setState({ n: 9 })
    expect(seen).toEqual([2, 3])
    expect(store.getState().n).toBe(9)
  })

  it('lets a listener unsubscribe another one while notifying', () => {
    const store = createStore(0)
    const calls: string[] = []
    const offB = store.subscribe(() => calls.push('b'))
    store.subscribe(() => {
      calls.push('a')
      offB()
    })
    store.setState(1)
    store.setState(2)
    expect(calls).toEqual(['b', 'a', 'a'])
  })
})

describe('createLifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('starts once for several users and stops after the last one left', () => {
    const start = vi.fn()
    const stop = vi.fn()
    const life = createLifecycle(start, stop)
    life.retain()
    life.retain()
    expect(start).toHaveBeenCalledTimes(1)
    life.release()
    vi.runAllTimers()
    expect(stop).not.toHaveBeenCalled()
    life.release()
    expect(stop).not.toHaveBeenCalled()
    vi.runAllTimers()
    expect(stop).toHaveBeenCalledTimes(1)
  })

  it('survives the StrictMode mount, unmount, mount sequence without restarting', () => {
    const start = vi.fn()
    const stop = vi.fn()
    const life = createLifecycle(start, stop)
    life.retain()
    life.release()
    life.retain()
    vi.runAllTimers()
    expect(start).toHaveBeenCalledTimes(1)
    expect(stop).not.toHaveBeenCalled()
  })

  it('can be started again after a stop', () => {
    const start = vi.fn()
    const stop = vi.fn()
    const life = createLifecycle(start, stop)
    life.retain()
    life.release()
    vi.runAllTimers()
    life.retain()
    expect(start).toHaveBeenCalledTimes(2)
    expect(stop).toHaveBeenCalledTimes(1)
  })

  it('ignores a release without a retain', () => {
    const start = vi.fn()
    const stop = vi.fn()
    const life = createLifecycle(start, stop)
    life.release()
    vi.runAllTimers()
    expect(stop).not.toHaveBeenCalled()
    life.retain()
    expect(start).toHaveBeenCalledTimes(1)
  })
})
