/**
 * Tiny typed event emitter used by services and by the renderer-side connection objects.
 *
 *   type Events = { change: [value: number]; closed: [] }
 *   const emitter = createEmitter<Events>()
 *   const off = emitter.on('change', (value) => …)   // `on` returns the unsubscribe function
 *
 * No dependencies (works in main, in sandboxed renderers and in the preload). A listener that
 * throws does not stop the others; the error goes to the `onError` hook (default: rethrown
 * asynchronously so it reaches the process / window error handler).
 */

/** Event name -> listener argument tuple. */
export type EventMap = Record<string, unknown[]>

export type Listener<A extends unknown[]> = (...args: A) => void

/** The read side: what consumers of a service see. */
export interface Emitter<E extends { [K in keyof E]: unknown[] }> {
  /** Subscribes and returns the function that unsubscribes (idempotent). */
  on<K extends keyof E>(event: K, listener: Listener<E[K]>): () => void
  /** Like `on`, but the listener is removed before its first call. */
  once<K extends keyof E>(event: K, listener: Listener<E[K]>): () => void
  off<K extends keyof E>(event: K, listener: Listener<E[K]>): void
}

/** The write side, kept by the owner of the emitter. */
export interface EmitterController<E extends { [K in keyof E]: unknown[] }> extends Emitter<E> {
  emit<K extends keyof E>(event: K, ...args: E[K]): void
  listenerCount<K extends keyof E>(event: K): number
  /** Removes the listeners of one event, or all of them. */
  clear(event?: keyof E): void
}

function reportAsync(error: unknown): void {
  setTimeout(() => {
    throw error
  }, 0)
}

export function createEmitter<E extends { [K in keyof E]: unknown[] }>(onError: (error: unknown) => void = reportAsync): EmitterController<E> {
  type AnyListener = (...args: unknown[]) => void
  const listeners = new Map<keyof E, Set<AnyListener>>()

  const off = <K extends keyof E>(event: K, listener: Listener<E[K]>): void => {
    const set = listeners.get(event)
    if (!set) return
    set.delete(listener as unknown as AnyListener)
    if (set.size === 0) listeners.delete(event)
  }

  const on = <K extends keyof E>(event: K, listener: Listener<E[K]>): (() => void) => {
    let set = listeners.get(event)
    if (!set) {
      set = new Set()
      listeners.set(event, set)
    }
    set.add(listener as unknown as AnyListener)
    return () => off(event, listener)
  }

  return {
    on,
    off,
    once(event, listener) {
      const wrapped = ((...args: Parameters<typeof listener>) => {
        stop()
        listener(...args)
      }) as typeof listener
      const stop = on(event, wrapped)
      return stop
    },
    emit(event, ...args) {
      const set = listeners.get(event)
      if (!set) return
      // iterate over a copy: listeners may subscribe / unsubscribe while being called
      for (const listener of [...set]) {
        if (!set.has(listener)) continue
        try {
          listener(...args)
        } catch (error) {
          onError(error)
        }
      }
    },
    listenerCount(event) {
      return listeners.get(event)?.size ?? 0
    },
    clear(event) {
      if (event === undefined) listeners.clear()
      else listeners.delete(event)
    }
  }
}
