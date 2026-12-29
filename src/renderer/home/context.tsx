/** React access to the main-window store: `useMainData()`, `useConfig()`, `useDeviceStatus()`… */
import { createContext, useCallback, useContext, type ReactNode } from 'react'
import type { ConfigPatch, PublicConfig } from '@shared/config'
import type { DeviceStatus, LocalServerStatus, MainRoute, PeerEntry, SessionSummary } from '@shared/ipc'
import { useToast } from '../shared/components'
import { useStore } from '../shared/hooks/useStore'
import { useT } from '../shared/i18n/I18nProvider'
import type { MainData, MainStore } from './main-store'

const StoreContext = createContext<MainStore | null>(null)
const DataContext = createContext<MainData | null>(null)

export function useMainStore(): MainStore {
  const store = useContext(StoreContext)
  if (!store) throw new Error('useMainStore outside <MainProvider>')
  return store
}

/** Renders its children once `main:getInit` has answered. */
export function MainProvider({ store, children, fallback }: { store: MainStore; children: ReactNode; fallback?: ReactNode }) {
  const state = useStore(store)
  return (
    <StoreContext.Provider value={store}>
      {state.status === 'ready' ? <DataContext.Provider value={state}>{children}</DataContext.Provider> : (fallback ?? null)}
    </StoreContext.Provider>
  )
}

export function useMainData(): MainData {
  const data = useContext(DataContext)
  if (!data) throw new Error('useMainData outside <MainProvider>')
  return data
}

export function useConfig(): PublicConfig {
  return useMainData().config
}

export function useDeviceStatus(): DeviceStatus {
  return useMainData().device
}

export function useLocalServer(): LocalServerStatus {
  return useMainData().localServer
}

export function usePeers(): PeerEntry[] {
  return useMainData().peers
}

export function useSessions(): SessionSummary[] {
  return useMainData().sessions
}

export function useRoute(): [MainRoute, (route: MainRoute) => void] {
  const store = useMainStore()
  return [useMainData().route, store.navigate]
}

/**
 * Saves a settings change. Settings are applied one control at a time ("los cambios se guardan
 * automáticamente"); a refused change is reported with a toast and the control snaps back because
 * the config in the store did not change.
 */
export function useUpdateConfig(): (patch: ConfigPatch) => Promise<boolean> {
  const store = useMainStore()
  const toast = useToast()
  const t = useT()
  return useCallback(
    async (patch) => {
      try {
        const result = await store.updateConfig(patch)
        if (!result.ok) toast(t('settings.saveError'), { icon: 'alert' })
        return result.ok
      } catch {
        toast(t('settings.saveError'), { icon: 'alert' })
        return false
      }
    },
    [store, toast, t]
  )
}

/** Alias if the user gave one, else the grouped id. Never the self-reported name. */
export function peerTitle(peer: { id: string; alias: string | null }, formatId: (id: string) => string): string {
  return peer.alias && peer.alias.trim() !== '' ? peer.alias : formatId(peer.id)
}
