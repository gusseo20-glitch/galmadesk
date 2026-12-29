/**
 * The only door from UI components to the main process. Components never touch `window.galma`
 * directly: they use these hooks, so tests and the preview harness can inject a fake bridge.
 */
import { createContext, useContext, useEffect, useRef, type ReactNode } from 'react'
import type { GalmaBridge, IpcEventChannel, IpcEventMap } from '@shared/ipc'

const BridgeContext = createContext<GalmaBridge | null>(null)

export interface BridgeProviderProps {
  /** Defaults to `window.galma` (the preload bridge). */
  bridge?: GalmaBridge | undefined
  children: ReactNode
}

export function BridgeProvider({ bridge, children }: BridgeProviderProps) {
  return <BridgeContext.Provider value={bridge ?? window.galma}>{children}</BridgeContext.Provider>
}

export function useBridge(): GalmaBridge {
  const bridge = useContext(BridgeContext)
  if (bridge) return bridge
  if (typeof window !== 'undefined' && window.galma) return window.galma
  throw new Error('no bridge: wrap the tree in <BridgeProvider> or load the preload script')
}

/** `const invoke = useInvoke(); await invoke('config:update', patch)`. */
export function useInvoke(): GalmaBridge['invoke'] {
  return useBridge().invoke
}

/** Subscribes to a main -> renderer event for the life of the component. The listener may change between renders. */
export function useEvent<K extends IpcEventChannel>(channel: K, listener: (...args: IpcEventMap[K]) => void): void {
  const bridge = useBridge()
  const latest = useRef(listener)
  latest.current = listener
  useEffect(() => bridge.on(channel, (...args) => latest.current(...args)), [bridge, channel])
}
