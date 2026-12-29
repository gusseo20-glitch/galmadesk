import { useRef, type KeyboardEvent } from 'react'
import type { SettingsSection } from '@shared/ipc'
import type { MessageKey } from '@shared/i18n'
import { useAppInfo } from '../../shared/app/AppRoot'
import { AppBar, Icon, type IconName } from '../../shared/components'
import { useT } from '../../shared/i18n/I18nProvider'
import { useMainStore } from '../context'
import { About } from './About'
import { DisplaySettings } from './Display'
import { General } from './General'
import { Network } from './Network'
import { Security } from './Security'
import './settings.css'

const SECTIONS: ReadonlyArray<{ id: SettingsSection; icon: IconName; label: MessageKey }> = [
  { id: 'general', icon: 'sliders', label: 'settings.nav.general' },
  { id: 'security', icon: 'shield', label: 'settings.nav.security' },
  { id: 'network', icon: 'globe', label: 'settings.nav.network' },
  { id: 'display', icon: 'monitor', label: 'settings.nav.display' },
  { id: 'about', icon: 'info', label: 'settings.nav.about' }
]

/** Settings route of the main window: section list on the left, grouped rows on the right. */
export function Settings({ section }: { section: SettingsSection }) {
  const t = useT()
  const info = useAppInfo()
  const store = useMainStore()
  const nav = useRef<HTMLElement>(null)

  const go = (id: SettingsSection): void => store.navigate({ view: 'settings', section: id })

  const onNavKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    const index = SECTIONS.findIndex((entry) => entry.id === section)
    let next = -1
    if (event.key === 'ArrowDown') next = Math.min(SECTIONS.length - 1, index + 1)
    else if (event.key === 'ArrowUp') next = Math.max(0, index - 1)
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = SECTIONS.length - 1
    const target = SECTIONS[next]
    if (!target) return
    event.preventDefault()
    go(target.id)
    nav.current?.querySelectorAll<HTMLElement>('.nav-item')[next]?.focus()
  }

  return (
    <div className="app" data-view="settings" data-section={section}>
      <AppBar title={t('settings.title')} onBack={() => store.navigate({ view: 'home' })} backLabel={t('settings.back')}>
        <span className="t-caption t-subtle">{t('settings.autosave')}</span>
      </AppBar>
      <div className="settings">
        <nav ref={nav} className="settings__nav" aria-label={t('settings.navLabel')} onKeyDown={onNavKeyDown}>
          {SECTIONS.map((entry) => (
            <button key={entry.id} type="button" className="nav-item" data-nav={entry.id} aria-current={entry.id === section ? 'page' : undefined} tabIndex={entry.id === section ? 0 : -1} onClick={() => go(entry.id)}>
              <Icon name={entry.icon} size={18} />
              {t(entry.label)}
            </button>
          ))}
          <div className="settings__nav-foot">{t('settings.versionShort', { version: info.version })}</div>
        </nav>
        <main className="settings__pane" key={section}>
          {section === 'general' ? <General /> : section === 'security' ? <Security /> : section === 'network' ? <Network /> : section === 'display' ? <DisplaySettings /> : <About />}
        </main>
      </div>
    </div>
  )
}
