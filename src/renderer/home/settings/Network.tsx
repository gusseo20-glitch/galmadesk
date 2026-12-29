import { useEffect, useState } from 'react'
import { ICE_CREDENTIAL_MAX, ICE_MAX_SERVERS, ICE_URL_MAX, ICE_USERNAME_MAX, URL_MAX } from '@shared/constants'
import { normalizeServerUrl, type IceServer } from '@shared/protocol'
import { useBridge } from '../../shared/bridge/context'
import { Badge, Button, Dialog, Icon, IconButton, Spinner, Switch, TextField, TextInput, useToast } from '../../shared/components'
import { useT } from '../../shared/i18n/I18nProvider'
import { useConfig, useDeviceStatus, useLocalServer, useUpdateConfig } from '../context'
import { serverTestMessage, type ServerTestView } from '../ServerUrlDialog'
import { Group, SectionHead, Setting } from './parts'

const ICE_URL = /^(stun|stuns|turn|turns):[^\s]+$/

/** What the "add ICE server" form produces, or why it cannot. */
export function buildIceServer(url: string, username: string, credential: string): { ok: true; server: IceServer } | { ok: false; error: 'url' | 'credentials' } {
  const value = url.trim()
  if (!ICE_URL.test(value) || value.length > ICE_URL_MAX) return { ok: false, error: 'url' }
  const isTurn = value.startsWith('turn')
  if (!isTurn) return { ok: true, server: { urls: [value] } }
  if (username.trim() === '' || credential === '') return { ok: false, error: 'credentials' }
  return { ok: true, server: { urls: [value], username: username.trim(), credential } }
}

function parsePort(text: string): number | null {
  if (!/^[0-9]{4,5}$/.test(text.trim())) return null
  const port = Number(text.trim())
  return port >= 1024 && port <= 65535 ? port : null
}

/** Settings > Red. */
export function Network() {
  const t = useT()
  const bridge = useBridge()
  const toast = useToast()
  const { network } = useConfig()
  const device = useDeviceStatus()
  const localServer = useLocalServer()
  const update = useUpdateConfig()

  const fixedByEnv = device.server.source === 'env'
  const [url, setUrl] = useState(network.serverUrl)
  const [urlError, setUrlError] = useState(false)
  const [test, setTest] = useState<ServerTestView>({ state: 'idle' })
  const [iceDialog, setIceDialog] = useState(false)
  const [port, setPort] = useState(String(network.localServer.port))
  const [portError, setPortError] = useState(false)

  useEffect(() => {
    setUrl(network.serverUrl)
    setUrlError(false)
  }, [network.serverUrl])
  useEffect(() => {
    setPort(String(network.localServer.port))
    setPortError(false)
  }, [network.localServer.port])

  const commitUrl = (): void => {
    const value = url.trim()
    if (value === network.serverUrl) return
    if (value !== '' && normalizeServerUrl(value) === null) {
      setUrlError(true)
      return
    }
    void update({ network: { serverUrl: value } })
  }

  const runTest = (): void => {
    const target = fixedByEnv ? device.server.url : url.trim() !== '' ? url : device.server.url
    if (normalizeServerUrl(target) === null) {
      setUrlError(true)
      return
    }
    setTest({ state: 'testing' })
    bridge.invoke('server:test', { url: target }).then(
      (result) => setTest(result.ok ? { state: 'ok', latencyMs: result.latencyMs } : { state: 'error', message: serverTestMessage(result.error, target, t) }),
      () => setTest({ state: 'error', message: t('errors.unknown') })
    )
  }

  const commitPort = (): void => {
    const value = parsePort(port)
    if (value === null) {
      setPortError(true)
      return
    }
    if (value !== network.localServer.port) void update({ network: { localServer: { port: value } } })
  }

  const state = device.server.state
  const statusBadge =
    state === 'online' ? (
      <Badge tone="success" dot="online">
        {test.state === 'ok' ? t('settings.network.server.connected', { ms: Math.round(test.latencyMs) }) : t('settings.network.server.status.connected')}
      </Badge>
    ) : state === 'connecting' ? (
      <Badge>
        <Spinner size="sm" />
        {t('settings.network.server.connecting')}
      </Badge>
    ) : state === 'unconfigured' ? (
      <Badge>{t('settings.network.server.status.unconfigured')}</Badge>
    ) : (
      <Badge tone="warning" icon="alert">
        {t('settings.network.server.unreachable')}
      </Badge>
    )

  const sourceNote = fixedByEnv ? t('settings.network.server.envNote') : device.server.source === 'local-server' ? t('settings.network.server.localNote') : device.server.source === 'build-default' ? t('settings.network.server.defaultNote') : null

  return (
    <section className="section" aria-labelledby="t-network">
      <SectionHead id="t-network" title={t('settings.nav.network')} subtitle={t('settings.network.subtitle')} />

      <Group title={t('settings.network.server.title')} aside={<span data-testid="server-status">{statusBadge}</span>}>
        <Setting stack label={t('settings.network.server.url')} htmlFor="server-url">
          <div className="inline">
            <TextInput
              id="server-url"
              data-testid="server-url"
              mono
              maxLength={URL_MAX}
              placeholder={t('settings.network.server.placeholder')}
              value={fixedByEnv ? device.server.url : url}
              disabled={fixedByEnv}
              invalid={urlError}
              aria-describedby="server-url-note"
              onChange={(event) => {
                setUrl(event.target.value)
                setUrlError(false)
                setTest({ state: 'idle' })
              }}
              onBlur={commitUrl}
              onKeyDown={(event) => {
                if (event.key === 'Enter') commitUrl()
                else if (event.key === 'Escape') {
                  event.stopPropagation()
                  setUrl(network.serverUrl)
                  setUrlError(false)
                }
              }}
            />
            <Button busy={test.state === 'testing'} data-testid="server-test" onClick={runTest}>
              {t('settings.network.server.test')}
            </Button>
          </div>
          <div id="server-url-note" className="setting__notes">
            {urlError ? (
              <p className="field__error" role="alert">
                <Icon name="alert" />
                <span>{t('errors.serverUrlInvalid')}</span>
              </p>
            ) : test.state === 'ok' ? (
              <p className="t-small t-success inline-status" role="status" data-testid="server-test-result">
                <Icon name="check" />
                {t('settings.network.server.testOk')}
              </p>
            ) : test.state === 'error' ? (
              <p className="field__error" role="alert" data-testid="server-test-result">
                <Icon name="alert" />
                <span>{test.message}</span>
              </p>
            ) : sourceNote ? (
              <p className="field__hint">{sourceNote}</p>
            ) : null}
            {!fixedByEnv && network.serverUrl !== '' ? (
              <Button variant="link" className="t-small" onClick={() => void update({ network: { serverUrl: '' } })}>
                {t('settings.network.server.restore')}
              </Button>
            ) : null}
          </div>
        </Setting>
      </Group>

      <Group title={t('settings.network.ice.title')}>
        {network.iceServers.length === 0 ? <div className="ice ice--empty t-muted">{t('settings.network.ice.empty')}</div> : null}
        {network.iceServers.map((server, index) => {
          const first = server.urls[0] ?? ''
          const turn = first.startsWith('turn')
          return (
            <div className="ice" key={`${index}:${first}`}>
              <span className="ice__url truncate">{server.urls.join(', ')}</span>
              {turn ? (
                server.username ? (
                  <Badge icon="key">{t('settings.network.ice.turnWithCredentials')}</Badge>
                ) : (
                  <Badge>TURN</Badge>
                )
              ) : (
                <Badge>STUN</Badge>
              )}
              <IconButton icon="trash" label={t('settings.network.ice.remove')} onClick={() => void update({ network: { iceServers: network.iceServers.filter((_, at) => at !== index) } })} />
            </div>
          )
        })}
        <div className="ice">
          {network.iceServers.length < ICE_MAX_SERVERS ? (
            <Button variant="link" className="t-small" icon="plus" data-testid="ice-add" onClick={() => setIceDialog(true)}>
              {t('settings.network.ice.add')}
            </Button>
          ) : (
            <span className="t-small t-muted">{t('settings.network.ice.full', { count: ICE_MAX_SERVERS })}</span>
          )}
        </div>
        <Setting label={t('settings.network.ice.relayOnly.label')} hint={t('settings.network.ice.relayOnly.hint')}>
          <Switch label={t('settings.network.ice.relayOnly.label')} checked={network.relayOnly} onChange={(relayOnly) => void update({ network: { relayOnly } })} />
        </Setting>
      </Group>

      <Group title={t('settings.network.local.title')}>
        <Setting label={t('settings.network.local.enable.label')} hint={t('settings.network.local.enable.hint')}>
          <Switch label={t('settings.network.local.enable.label')} checked={network.localServer.enabled} onChange={(enabled) => void update({ network: { localServer: { enabled } } })} />
        </Setting>
        <Setting
          compact
          label={t('settings.network.local.port')}
          htmlFor="local-port"
          hint={
            portError ? (
              <span className="t-danger setting__error" role="alert">
                <Icon name="alert" />
                {t('settings.network.local.portError')}
              </span>
            ) : null
          }
        >
          <TextInput
            id="local-port"
            data-testid="local-port"
            className="input--port num"
            inputMode="numeric"
            maxLength={5}
            value={port}
            invalid={portError}
            onChange={(event) => {
              setPort(event.target.value.replace(/\D/g, ''))
              setPortError(false)
            }}
            onBlur={commitPort}
            onKeyDown={(event) => {
              if (event.key === 'Enter') commitPort()
            }}
          />
        </Setting>
        {network.localServer.enabled ? (
          localServer.state === 'running' ? (
            localServer.urls.slice(0, 3).map((address) => (
              <Setting key={address} sub compact label={<span className="setting__aside"><span className="t-muted">{t('settings.network.local.address')}</span> <span className="mono selectable">{address}</span></span>}>
                <div className="setting__control">
                  <Button size="sm" icon="copy" onClick={() => void bridge.invoke('system:copyText', { text: address }).then(() => toast(t('settings.network.local.copied'), { icon: 'check' }))}>
                    {t('common.copy')}
                  </Button>
                </div>
              </Setting>
            ))
          ) : localServer.state === 'error' ? (
            <div className="setting setting--sub setting--compact">
              <p className="field__error" role="alert" data-testid="local-error">
                <Icon name="alert" />
                <span>{localServer.error === 'port-in-use' ? t('errors.portInUse', { port: localServer.port }) : t('settings.network.local.failed')}</span>
              </p>
            </div>
          ) : (
            <div className="setting setting--sub setting--compact">
              <span className="inline-status t-muted">
                <Spinner size="sm" />
                {t('settings.network.local.starting')}
              </span>
            </div>
          )
        ) : null}
      </Group>

      <IceDialog
        open={iceDialog}
        onClose={() => setIceDialog(false)}
        onAdd={(server) => {
          setIceDialog(false)
          void update({ network: { iceServers: [...network.iceServers, server] } })
        }}
      />
    </section>
  )
}

function IceDialog({ open, onClose, onAdd }: { open: boolean; onClose(): void; onAdd(server: IceServer): void }) {
  const t = useT()
  const [url, setUrl] = useState('')
  const [username, setUsername] = useState('')
  const [credential, setCredential] = useState('')
  const [error, setError] = useState<'url' | 'credentials' | null>(null)

  useEffect(() => {
    if (open) {
      setUrl('')
      setUsername('')
      setCredential('')
      setError(null)
    }
  }, [open])

  const submit = (): void => {
    const result = buildIceServer(url, username, credential)
    if (result.ok) onAdd(result.server)
    else setError(result.error)
  }

  const isTurn = url.trim().startsWith('turn')
  return (
    <Dialog
      open={open}
      onClose={onClose}
      onSubmit={submit}
      title={t('settings.network.ice.dialog.title')}
      width={420}
      actions={
        <>
          <Button onClick={onClose}>{t('common.cancel')}</Button>
          <Button variant="primary" type="submit" data-testid="ice-save">
            {t('common.add')}
          </Button>
        </>
      }
    >
      <div className="dialog__gap" />
      <TextField
        label={t('settings.network.ice.dialog.url')}
        mono
        data-autofocus
        data-testid="ice-url"
        placeholder="stun:stun.example.org:3478"
        maxLength={ICE_URL_MAX}
        value={url}
        error={error === 'url' ? t('errors.iceUrlInvalid') : null}
        onChange={(event) => {
          setUrl(event.target.value)
          setError(null)
        }}
      />
      <TextField label={t('settings.network.ice.dialog.username')} disabled={!isTurn} maxLength={ICE_USERNAME_MAX} value={username} onChange={(event) => setUsername(event.target.value)} />
      <TextField
        label={t('settings.network.ice.dialog.credential')}
        type="password"
        autoComplete="new-password"
        disabled={!isTurn}
        maxLength={ICE_CREDENTIAL_MAX}
        value={credential}
        error={error === 'credentials' ? t('settings.network.ice.errorCredentials') : null}
        onChange={(event) => {
          setCredential(event.target.value)
          setError(null)
        }}
      />
    </Dialog>
  )
}
