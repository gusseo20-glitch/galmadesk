/**
 * Common root of every window: bridge, application info, language, toasts.
 *
 * Language and theme are decided by the main process (`AppInfo.appearance` and the
 * `app:appearance` event). The theme itself needs no code here: main sets
 * `nativeTheme.themeSource`, which drives `prefers-color-scheme`, and tokens.css follows it.
 * `data-theme` on <html> is only used by the preview harness.
 */
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import type { AppInfo, Appearance, GalmaBridge } from '@shared/ipc'
import { BridgeProvider, useBridge } from '../bridge/context'
import { ToastProvider } from '../components/Toast'
import { I18nProvider } from '../i18n/I18nProvider'

const AppInfoContext = createContext<AppInfo | null>(null)

/** Application info of this window. Only valid below <AppRoot>, which renders nothing until it is known. */
export function useAppInfo(): AppInfo {
  const info = useContext(AppInfoContext)
  if (!info) throw new Error('useAppInfo outside <AppRoot>')
  return info
}

/** True on macOS, where the tray is the menu bar and the main modifier is Cmd. */
export function useIsMac(): boolean {
  return useAppInfo().platform === 'darwin'
}

function InfoGate({ children }: { children: ReactNode }) {
  const bridge = useBridge()
  const [info, setInfo] = useState<AppInfo | null>(null)
  const [appearance, setAppearance] = useState<Appearance | null>(null)

  useEffect(() => {
    let alive = true
    // subscribe first, then ask: an appearance change can never be missed in between
    const off = bridge.on('app:appearance', (next) => {
      if (alive) setAppearance(next)
    })
    bridge.invoke('app:getInfo').then(
      (value) => {
        if (alive) setInfo(value)
      },
      () => undefined
    )
    return () => {
      alive = false
      off()
    }
  }, [bridge])

  const language = (appearance ?? info?.appearance)?.language
  useEffect(() => {
    if (language) document.documentElement.lang = language
  }, [language])

  // under GALMADESK_E2E animations are switched off (the only thing the flag changes in a renderer)
  const e2e = info?.e2e === true
  useEffect(() => {
    if (e2e) document.documentElement.dataset['e2e'] = '1'
  }, [e2e])

  if (!info || !language) return null
  const current: AppInfo = appearance ? { ...info, appearance } : info
  return (
    <AppInfoContext.Provider value={current}>
      <I18nProvider lang={language}>
        <ToastProvider>{children}</ToastProvider>
      </I18nProvider>
    </AppInfoContext.Provider>
  )
}

export interface AppRootProps {
  /** Defaults to `window.galma`. Tests and previews pass a fake. */
  bridge?: GalmaBridge | undefined
  children: ReactNode
}

export function AppRoot({ bridge, children }: AppRootProps) {
  return (
    <BridgeProvider bridge={bridge}>
      <InfoGate>{children}</InfoGate>
    </BridgeProvider>
  )
}
