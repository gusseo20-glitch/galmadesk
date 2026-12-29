import type { OpenTarget } from '@shared/ipc'
import type { MessageKey } from '@shared/i18n'
import { formatDeviceId } from '@shared/protocol'
import { useAppInfo } from '../../shared/app/AppRoot'
import { useBridge } from '../../shared/bridge/context'
import { Card, Icon, IconButton, Logo, Wordmark, useToast, type IconName } from '../../shared/components'
import { useT } from '../../shared/i18n/I18nProvider'
import { useDeviceStatus } from '../context'
import { Group, SectionHead, Setting } from './parts'

const PLATFORM_NAMES = { linux: 'Linux', win32: 'Windows', darwin: 'macOS' } as const

const LINKS: ReadonlyArray<{ target: OpenTarget; label: MessageKey; icon: IconName }> = [
  { target: 'licenses', label: 'settings.about.licenses', icon: 'chevron-right' },
  { target: 'changelog', label: 'settings.about.changelog', icon: 'chevron-right' },
  { target: 'logs-folder', label: 'settings.about.logs', icon: 'external' }
]

/** Settings > Acerca de. There is deliberately no update check in v1. */
export function About() {
  const t = useT()
  const info = useAppInfo()
  const bridge = useBridge()
  const toast = useToast()
  const device = useDeviceStatus()
  return (
    <section className="section" aria-labelledby="t-about">
      <SectionHead id="t-about" title={t('settings.nav.about')} />
      <Card className="about">
        <Logo size={72} className="about__logo" />
        <div>
          <Wordmark className="about__wordmark" />
          <div className="about__meta">{t('settings.about.version', { version: info.version, arch: PLATFORM_NAMES[info.platform] })}</div>
          <div className="about__meta">{t('settings.about.runtime', { electron: info.versions.electron, chromium: info.versions.chrome, node: info.versions.node })}</div>
        </div>
      </Card>

      <Group title={t('settings.about.identity.title')}>
        <Setting label={t('settings.about.identity.id')}>
          <span className="id t-strong selectable">{device.id ? formatDeviceId(device.id) : '—'}</span>
        </Setting>
        <Setting label={t('settings.about.identity.fingerprint.label')} hint={t('settings.about.identity.fingerprint.hint')}>
          <div className="setting__control">
            <span className="fingerprint selectable" data-testid="fingerprint">
              {device.fingerprint}
            </span>
            <IconButton
              icon="copy"
              label={t('settings.about.identity.fingerprint.copy')}
              onClick={() => void bridge.invoke('system:copyText', { text: device.fingerprint }).then(() => toast(t('settings.about.fingerprintCopied'), { icon: 'check' }))}
            />
          </div>
        </Setting>
      </Group>

      <Group>
        {LINKS.map((link) => (
          <button key={link.target} type="button" className="linkrow" onClick={() => void bridge.invoke('system:open', { target: link.target })}>
            <span>{t(link.label)}</span>
            <Icon name={link.icon} />
          </button>
        ))}
      </Group>
      <p className="tagline">{t('app.tagline')}</p>
    </section>
  )
}
