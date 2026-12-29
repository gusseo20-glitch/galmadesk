import { useEffect, useSyncExternalStore } from 'react'
import type { ReadableStore } from '../lib/store'

/** Reads a store; re-renders when it changes. */
export function useStore<S>(store: ReadableStore<S>): S {
  return useSyncExternalStore(store.subscribe, store.getState, store.getState)
}

/** Keeps a window store started while the component is mounted (see createLifecycle). */
export function useRetain(store: { retain(): void; release(): void }): void {
  useEffect(() => {
    store.retain()
    return () => store.release()
  }, [store])
}
