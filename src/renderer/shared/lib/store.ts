/** A minimal observable value: the window stores are built on it and React reads it with useSyncExternalStore. */
export interface ReadableStore<S> {
  getState(): S
  subscribe(listener: () => void): () => void
}

export interface WritableStore<S> extends ReadableStore<S> {
  setState(next: S | ((previous: S) => S)): void
}

export function createStore<S>(initial: S): WritableStore<S> {
  let state = initial
  const listeners = new Set<() => void>()
  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    setState(next) {
      const value = typeof next === 'function' ? (next as (previous: S) => S)(state) : next
      if (Object.is(value, state)) return
      state = value
      for (const listener of [...listeners]) listener()
    }
  }
}

/**
 * Start / stop bookkeeping for a store that owns bridge subscriptions. `retain` starts it on the
 * first user; `release` stops it shortly after the last one left, so React StrictMode's
 * mount → unmount → mount sequence does not call `<role>:getInit` twice.
 */
export function createLifecycle(start: () => void, stop: () => void): { retain(): void; release(): void } {
  let users = 0
  let started = false
  let timer: ReturnType<typeof setTimeout> | null = null
  return {
    retain() {
      users++
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      if (!started) {
        started = true
        start()
      }
    },
    release() {
      users = Math.max(0, users - 1)
      if (users > 0 || timer !== null) return
      timer = setTimeout(() => {
        timer = null
        if (users === 0 && started) {
          started = false
          stop()
        }
      }, 0)
    }
  }
}
