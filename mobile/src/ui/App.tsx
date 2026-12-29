import { useEffect, useRef, useSyncExternalStore } from 'react'
import type { Lang } from '@shared/i18n'
import { I18nProvider } from '../../../src/renderer/session/i18n'
import type { HomeState, MobileCore } from '../engine/viewer-core'
import { Home } from './Home'
import { Session } from './Session'

declare global {
  interface Window {
    /** Called by the Android shell for the system back button; true = handled by the page. */
    galmadeskBack?: () => boolean
  }
}

export type BackHandler = () => boolean

export function useHome(core: MobileCore): HomeState {
  const cache = useRef<HomeState | null>(null)
  return useSyncExternalStore(
    (listener) =>
      core.home.subscribe((next) => {
        cache.current = next
        listener()
      }),
    () => (cache.current ??= core.home.get())
  )
}

export function App({ core, lang }: { core: MobileCore; lang: Lang }) {
  const home = useHome(core)
  // the session screen registers what "back" means while it is open
  const back = useRef<BackHandler | null>(null)
  useEffect(() => {
    window.galmadeskBack = () => back.current?.() ?? false
    return () => {
      delete window.galmadeskBack
    }
  }, [])

  return (
    <I18nProvider lang={lang}>
      {home.sessionId !== null ? <Session key={home.sessionId} core={core} touchMode={home.touchMode} back={back} /> : <Home core={core} home={home} />}
    </I18nProvider>
  )
}
