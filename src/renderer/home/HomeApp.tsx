/**
 * Root component of the main window (index.html): Home and the Settings route.
 *
 *   mount(<HomeApp />)                      production: talks to window.galma
 *   <HomeApp bridge={createFakeBridge()} /> tests and previews
 */
import { useEffect, useState } from 'react'
import type { GalmaBridge } from '@shared/ipc'
import { AppRoot } from '../shared/app/AppRoot'
import { useBridge } from '../shared/bridge/context'
import { isModalOpen } from '../shared/components'
import { useRetain } from '../shared/hooks/useStore'
import { useT } from '../shared/i18n/I18nProvider'
import { MainProvider, useMainData, useMainStore } from './context'
import { Home } from './Home'
import { createMainStore } from './main-store'
import { Settings } from './settings/Settings'
import './home.css'

export interface HomeAppProps {
  /** Defaults to `window.galma`. */
  bridge?: GalmaBridge
}

export function HomeApp({ bridge }: HomeAppProps) {
  return (
    <AppRoot bridge={bridge}>
      <MainWindow />
    </AppRoot>
  )
}

function MainWindow() {
  const bridge = useBridge()
  const [store] = useState(() => createMainStore(bridge))
  useRetain(store)
  return (
    <MainProvider store={store}>
      <Routes />
    </MainProvider>
  )
}

function isEditable(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)
}

function Routes() {
  const { route } = useMainData()
  const store = useMainStore()
  const bridge = useBridge()
  const t = useT()

  useEffect(() => {
    document.title = route.view === 'settings' ? `${t('settings.title')} · ${t('app.name')}` : t('app.name')
  }, [route.view, t])

  // window-level shortcuts that do not depend on the current view (design report 7.1)
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || isModalOpen()) return
      const mod = event.ctrlKey || event.metaKey
      if (mod && !event.shiftKey && !event.altKey && event.key === ',') {
        event.preventDefault()
        store.navigate({ view: 'settings', section: 'general' })
      } else if (event.key === 'F1') {
        event.preventDefault()
        void bridge.invoke('system:open', { target: 'help' })
      } else if (route.view === 'settings' && ((event.key === 'Escape' && !isEditable(event.target)) || (event.altKey && event.key === 'ArrowLeft'))) {
        event.preventDefault()
        store.navigate({ view: 'home' })
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [bridge, store, route.view])

  return route.view === 'settings' ? <Settings section={route.section} /> : <Home />
}
