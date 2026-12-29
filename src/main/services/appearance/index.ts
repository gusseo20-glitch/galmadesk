/** AppearanceService: resolved language and theme; follows the config and the OS. */
import { app, nativeTheme } from 'electron'
import { resolveLanguage } from '@shared/config'
import { createEmitter } from '@shared/emitter'
import type { Appearance } from '@shared/ipc'
import type { AppearanceService, ConfigStore, RuntimeEnv } from '../types'

export function createAppearance(config: ConfigStore, env: Pick<RuntimeEnv, 'languageOverride'>): AppearanceService {
  const emitter = createEmitter<{ changed: [appearance: Appearance] }>()
  const compute = (): Appearance => ({
    language: resolveLanguage(config.get().general.language, app.getLocale(), env.languageOverride),
    theme: nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
  })
  nativeTheme.themeSource = config.get().general.theme
  let current = compute()
  const refresh = (): void => {
    const next = compute()
    if (next.language === current.language && next.theme === current.theme) return
    current = next
    emitter.emit('changed', next)
  }
  config.on('changed', (next) => {
    nativeTheme.themeSource = next.general.theme
    refresh()
  })
  nativeTheme.on('updated', refresh)
  return { on: emitter.on, once: emitter.once, off: emitter.off, current: () => current }
}
