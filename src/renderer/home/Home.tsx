import { useRef } from 'react'
import { formatDeviceId } from '@shared/protocol'
import { useBridge } from '../shared/bridge/context'
import { AppBar, Banner, Button } from '../shared/components'
import { useT } from '../shared/i18n/I18nProvider'
import { ConnectCard, type ConnectCardHandle } from './ConnectCard'
import { peerTitle, useDeviceStatus, useMainStore, useSessions } from './context'
import { activeHostSession } from './main-store'
import { Recents } from './Recents'
import { ThisDeviceCard } from './ThisDeviceCard'

/** Home: this device, connect by id, recents and favourites. */
export function Home() {
  const t = useT()
  const bridge = useBridge()
  const store = useMainStore()
  const device = useDeviceStatus()
  const sessions = useSessions()
  const connect = useRef<ConnectCardHandle>(null)
  const hostSession = activeHostSession(sessions)

  return (
    <div className="app" data-view="home">
      <AppBar>
        <Button variant="ghost" size="sm" muted icon="help" onClick={() => void bridge.invoke('system:open', { target: 'help' })}>
          {t('common.help')}
        </Button>
        <Button variant="ghost" size="sm" muted icon="settings" data-testid="open-settings" onClick={() => store.navigate({ view: 'settings', section: 'general' })}>
          {t('common.settings')}
        </Button>
      </AppBar>

      <main className="home">
        {hostSession ? (
          <Banner
            className="home__session"
            icon="eye"
            role="status"
            actions={
              <Button variant="danger" size="sm" icon="exit" onClick={() => void bridge.invoke('sessions:end', { sessionId: hostSession.sessionId })}>
                {t('common.disconnect')}
              </Button>
            }
          >
            <b>{t(hostSession.phase === 'negotiating' ? 'home.session.connecting' : 'home.session.active', { name: peerTitle(hostSession.peer, formatDeviceId) })}</b>
          </Banner>
        ) : null}
        {device.securityNotice ? (
          <Banner tone="warning" icon="shield-alert" role="alert" className="home__notice" data-testid="security-notice">
            {t(device.securityNotice === 'unattended-reset' ? 'home.securityNotice.unattendedReset' : 'home.securityNotice.pinsReset')}
          </Banner>
        ) : null}
        {device.capability.hosting === 'wayland-unsupported' ? (
          <Banner tone="warning" icon="alert" className="home__notice">
            {t('home.capability.wayland')}
          </Banner>
        ) : device.capability.screenCapture === 'denied' ? (
          <Banner
            tone="warning"
            icon="alert"
            className="home__notice"
            actions={
              <Button size="sm" onClick={() => void bridge.invoke('system:openOsPermission', { permission: 'screen-recording' })}>
                {t('osPermission.open')}
              </Button>
            }
          >
            <b>{t('osPermission.screen.title')}.</b> {t('osPermission.screen.body')}
          </Banner>
        ) : device.capability.inputControl === 'denied' ? (
          <Banner
            tone="warning"
            icon="alert"
            className="home__notice"
            actions={
              <Button size="sm" onClick={() => void bridge.invoke('system:openOsPermission', { permission: 'accessibility' })}>
                {t('osPermission.open')}
              </Button>
            }
          >
            <b>{t('osPermission.input.title')}.</b> {t('osPermission.input.body')}
          </Banner>
        ) : device.capability.inputControl === 'unavailable' ? (
          <Banner tone="warning" icon="alert" className="home__notice">
            {t('home.capability.inputUnavailable')}
          </Banner>
        ) : null}

        <div className="home__top">
          <ThisDeviceCard />
          <ConnectCard ref={connect} />
        </div>
        <Recents onConnect={(id, viewOnly) => connect.current?.connect(id, viewOnly)} />
      </main>
    </div>
  )
}
