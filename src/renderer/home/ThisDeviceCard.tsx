import { useCallback, useEffect, useRef, useState } from 'react'
import type { ServerError } from '@shared/ipc'
import type { MessageKey } from '@shared/i18n'
import { formatDeviceId, serverNameFromUrl } from '@shared/protocol'
import { useBridge } from '../shared/bridge/context'
import { Badge, Banner, Button, Card, Icon, Spinner, isModalOpen, useToast } from '../shared/components'
import { useNow } from '../shared/hooks/useNow'
import { useT } from '../shared/i18n/I18nProvider'
import { remainingSeconds } from '../shared/lib/countdown'
import { spokenDigits } from '../shared/lib/device-id'
import { useConfig, useDeviceStatus, useLocalServer, useMainStore, useUpdateConfig } from './context'
import { homeStatus } from './main-store'
import { ServerUrlDialog } from './ServerUrlDialog'

const SERVER_ERROR_KEY: Record<Exclude<ServerError, 'unreachable'>, MessageKey> = {
  timeout: 'errors.server.timeout',
  'not-galmadesk': 'errors.server.notGalmadesk',
  version: 'errors.server.version',
  'bad-server-name': 'errors.server.badName',
  'rate-limited': 'errors.server.rateLimited',
  rejected: 'errors.server.rejected'
}

/** "Este equipo": this device's id, its connection state and the unattended-access shortcut. */
export function ThisDeviceCard() {
  const t = useT()
  const bridge = useBridge()
  const toast = useToast()
  const store = useMainStore()
  const device = useDeviceStatus()
  const config = useConfig()
  const localServer = useLocalServer()
  const updateConfig = useUpdateConfig()
  const status = homeStatus(device)
  const [copied, setCopied] = useState(false)
  const [urlDialog, setUrlDialog] = useState(false)
  const [startingLocal, setStartingLocal] = useState(false)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const retryAt = device.server.retryAt
  const now = useNow(1000, retryAt !== null)
  const host = serverNameFromUrl(device.server.url) ?? device.server.url

  const id = device.id
  const copyId = useCallback(() => {
    if (!id) return
    void bridge.invoke('system:copyText', { text: formatDeviceId(id) }).then(() => {
      setCopied(true)
      toast(t('home.thisDevice.copiedToast'), { icon: 'check' })
      if (copyTimer.current !== null) clearTimeout(copyTimer.current)
      copyTimer.current = setTimeout(() => setCopied(false), 2000)
    })
  }, [bridge, id, t, toast])

  useEffect(
    () => () => {
      if (copyTimer.current !== null) clearTimeout(copyTimer.current)
    },
    []
  )

  // Ctrl/Cmd+Shift+C copies this device's id from anywhere in Home
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === 'c' && !isModalOpen()) {
        event.preventDefault()
        copyId()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [copyId])

  const badge =
    status === 'online' ? (
      <Badge tone="success" dot="online">
        {t('status.online')}
      </Badge>
    ) : status === 'connecting' ? (
      <Badge>
        <Spinner size="sm" />
        {t('home.thisDevice.status.connecting')}
      </Badge>
    ) : status === 'paused' ? (
      <Badge tone="warning" icon="alert">
        {t('home.thisDevice.status.paused')}
      </Badge>
    ) : status === 'unconfigured' ? (
      <Badge>{t('settings.network.server.status.unconfigured')}</Badge>
    ) : status === 'replaced' ? (
      <Badge tone="warning" icon="alert">
        {t('home.thisDevice.status.replaced')}
      </Badge>
    ) : (
      <Badge tone="warning" icon="alert">
        {t('home.thisDevice.status.offline')}
      </Badge>
    )

  const offlineReason = (): string => {
    if (status === 'replaced') return t('home.thisDevice.replacedHint')
    if (retryAt !== null) return t('home.thisDevice.retrying', { seconds: remainingSeconds(retryAt, now) })
    const error = device.server.error
    if (error === null || error === 'unreachable') return t('errors.serverUnreachable', { host })
    return t(SERVER_ERROR_KEY[error], { host })
  }

  const enableLocalServer = (): void => {
    setStartingLocal(true)
    void updateConfig({ network: { localServer: { enabled: true } } }).finally(() => setStartingLocal(false))
  }

  return (
    <Card as="section" className="panel this-device" aria-labelledby="h-this" data-status={status}>
      <div className="panel__head">
        <div className="panel__title">
          <h2 className="t-title" id="h-this">
            {t('home.thisDevice.title')}
          </h2>
          <span className="device-name truncate" title={t('home.thisDevice.nameTooltip')}>
            {device.deviceName}
          </span>
        </div>
        <span data-testid="device-status">{badge}</span>
      </div>

      {status === 'unconfigured' ? (
        <div className="panel__body setup">
          <p className="setup__title t-strong">{t('home.setup.title')}</p>
          <p className="setup__body">{t('home.setup.body')}</p>
          <div className="setup__choices">
            <Button variant="primary" icon="server" busy={startingLocal || localServer.state === 'starting'} data-testid="setup-local" onClick={enableLocalServer}>
              {t('home.setup.local')}
            </Button>
            <Button icon="globe" data-testid="setup-remote" onClick={() => setUrlDialog(true)}>
              {t('home.setup.remote')}
            </Button>
          </div>
          {localServer.state === 'error' ? (
            <p className="field__error" role="alert">
              <Icon name="alert" />
              <span>{localServer.error === 'port-in-use' ? t('errors.portInUse', { port: localServer.port }) : t('settings.network.local.failed')}</span>
            </p>
          ) : null}
        </div>
      ) : status === 'identity-error' ? (
        <div className="panel__body">
          <Banner tone="danger" icon="shield-alert" role="alert">
            <b>{t('home.thisDevice.identityError.title')}.</b> {t('home.thisDevice.identityError.body')}
          </Banner>
        </div>
      ) : (
        <div className="panel__body">
          <div className="my-id">
            {id ? (
              <span className="my-id__value id selectable" data-testid="my-id" aria-label={t('home.thisDevice.idLabel', { id: spokenDigits(id) })}>
                {formatDeviceId(id)}
              </span>
            ) : (
              <span className="my-id__pending" data-testid="my-id-pending">
                {t('home.thisDevice.gettingId')}
              </span>
            )}
            {id ? (
              <Button icon={copied ? 'check' : 'copy'} tone={copied ? 'success' : undefined} data-testid="copy-id" onClick={copyId}>
                {copied ? t('common.copied') : t('common.copy')}
              </Button>
            ) : null}
          </div>
          <p className="my-id__hint">{t('home.thisDevice.hint')}</p>
        </div>
      )}

      <div className="panel__foot">
        {status === 'offline' || status === 'replaced' ? (
          <>
            <span className="status t-muted" role="status">
              <span className="truncate" title={offlineReason()}>
                {offlineReason()}
              </span>
            </span>
            <Button size="sm" icon="refresh" data-testid="retry" onClick={() => void bridge.invoke('server:reconnect')}>
              {t('common.retry')}
            </Button>
          </>
        ) : status === 'paused' ? (
          <>
            <span className="status t-muted">
              <Icon name="alert" />
              <span className="truncate">{t('home.thisDevice.status.paused')}</span>
            </span>
            <Button variant="link" className="t-small" onClick={() => void bridge.invoke('device:setIncomingPaused', { paused: false })}>
              {t('home.thisDevice.paused.resume')}
            </Button>
          </>
        ) : (
          <>
            <span className="status t-muted">
              <Icon name="key" />
              <span className="truncate">{device.unattendedActive ? t('home.unattended.on') : t('home.unattended.off')}</span>
            </span>
            <Button
              variant="link"
              className="t-small"
              data-testid="unattended-link"
              onClick={() => {
                if (config.security.unattended === null) store.intents.setState({ passwordDialog: true })
                store.navigate({ view: 'settings', section: 'security' })
              }}
            >
              {config.security.unattended === null ? t('home.unattended.setup') : t('home.unattended.manage')}
            </Button>
          </>
        )}
      </div>

      <ServerUrlDialog open={urlDialog} onClose={() => setUrlDialog(false)} />
    </Card>
  )
}
