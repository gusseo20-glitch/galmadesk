/**
 * Entry of the Android viewer (and of the same page in any Chromium 137+).
 * The page is self-contained: there is no Electron main process behind it. `createMobileCore`
 * plays that part and offers the same bridge the desktop viewer window uses.
 */
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { isLang, type Lang } from '@shared/i18n'
import '../../src/renderer/shared/styles/tokens.css'
import '../../src/renderer/shared/styles/ui.css'
import '../../src/renderer/shared/styles/kit.css'
import '../../src/renderer/session/session.css'
import './ui/mobile.css'
import { ensureIconSprite } from '../../src/renderer/shared/icons'
import { createIndexedDbStorage, createMemoryStorage, type Storage } from './engine/storage'
import { createMobileCore, wireDeviceName } from './engine/viewer-core'
import { App } from './ui/App'

function language(): Lang {
  const short = (navigator.language || 'es').slice(0, 2).toLowerCase()
  return isLang(short) ? short : 'es'
}

/** "Android · Pixel 8": the model comes from the Android shell (?device=…), else from the user agent. */
function deviceName(): string {
  const fromShell = new URLSearchParams(location.search).get('device')
  const fromAgent = /Android [^;)]*;\s*([^;)]+?)(?:\s+Build\/[^;)]*)?[;)]/.exec(navigator.userAgent)?.[1]
  const model = wireDeviceName(fromShell ?? fromAgent ?? '')
  // "K" is what recent Chromium reports instead of the model
  return model && model !== 'K' ? wireDeviceName(`Android · ${model}`) : 'Android'
}

function storage(): Storage {
  try {
    if (typeof indexedDB !== 'undefined') return createIndexedDbStorage()
  } catch {
    // fall through
  }
  // Without IndexedDB nothing can be kept: the app still works, with a new identity on every start.
  return createMemoryStorage()
}

const core = createMobileCore({
  storage: storage(),
  appVersion: __GALMADESK_VERSION__,
  language: language(),
  theme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
  deviceName: deviceName()
})
addEventListener('pagehide', (event) => {
  if (!event.persisted) core.dispose()
})

document.documentElement.lang = language()
ensureIconSprite()
const container = document.getElementById('root')
if (!container) throw new Error('missing #root')
createRoot(container).render(
  <StrictMode>
    <App core={core} lang={language()} />
  </StrictMode>
)
