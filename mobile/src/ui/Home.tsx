import { useEffect, useState, type FormEvent } from 'react'
import type { MessageKey } from '@shared/i18n'
import type { ServerError } from '@shared/ipc'
import { formatDeviceId, parseDeviceId, type DeviceId } from '@shared/protocol'
import { Icon, Wordmark } from '../../../src/renderer/shared/icons'
import { useI18n } from '../../../src/renderer/session/i18n'
import { connectErrorKey } from '../../../src/renderer/session/model'
import type { HomeState, MobileCore } from '../engine/viewer-core'

const SERVER_ERROR: Readonly<Record<ServerError, MessageKey>> = {
  unreachable: 'mobile.serverError.unreachable',
  timeout: 'mobile.serverError.timeout',
  'not-galmadesk': 'mobile.serverError.notGalmadesk',
  version: 'mobile.serverError.version',
  'bad-server-name': 'mobile.serverError.badServerName',
  'rate-limited': 'mobile.serverError.rateLimited',
  rejected: 'mobile.serverError.rejected'
}

const STATUS: Readonly<Record<HomeState['server']['state'], MessageKey>> = {
  online: 'mobile.status.online',
  connecting: 'mobile.status.connecting',
  offline: 'mobile.status.offline',
  unconfigured: 'mobile.status.unconfigured',
  replaced: 'mobile.status.replaced'
}

/** "123 456 789" while typing: digits only, grouped. */
function groupDigits(input: string): string {
  const digits = input.replace(/\D/g, '').slice(0, 9)
  return digits.replace(/(\d{3})(?=\d)/g, '$1 ')
}

export function Home({ core, home }: { core: MobileCore; home: HomeState }) {
  const { t } = useI18n()
  const [remote, setRemote] = useState('')
  const [viewOnly, setViewOnly] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [serverDraft, setServerDraft] = useState<string | null>(null)
  const [serverError, setServerError] = useState(false)

  useEffect(() => {
    document.title = 'GalmaDesk'
  }, [])

  const online = home.server.state === 'online'
  const serverValue = serverDraft ?? home.serverUrl
  const needsServer = home.ready && home.serverUrl === ''

  const connect = (id: string): void => {
    if (busy) return
    const parsed = parseDeviceId(id)
    if (parsed === null) return setError(t('mobile.connect.idInvalid'))
    if (parsed === home.id) return setError(t('mobile.connect.idSelf'))
    setError(null)
    setBusy(true)
    core.home.connect({ id: parsed, viewOnly }).then(
      (result) => {
        setBusy(false)
        if (!result.ok) setError(t(connectErrorKey(result.error), { name: formatDeviceId(parsed) }))
      },
      () => {
        setBusy(false)
        setError(t('errors.unknown'))
      }
    )
  }

  const onConnect = (event: FormEvent): void => {
    event.preventDefault()
    connect(remote)
  }

  const onSaveServer = (event: FormEvent): void => {
    event.preventDefault()
    void core.home.setServerUrl(serverValue).then((result) => {
      setServerError(!result.ok)
      if (result.ok) setServerDraft(null)
    })
  }

  const forget = (id: DeviceId): void => core.home.removePeer(id)

  return (
    <div className="m-home" data-testid="home" data-ready={home.ready ? '1' : '0'}>
      <header className="m-home__head">
        <Wordmark className="m-home__wordmark" />
        <span>{t('mobile.app.tagline')}</span>
      </header>

      {home.identityError ? (
        <div className="m-alert" role="alert" data-testid="identity-error" data-error={home.identityError}>
          <Icon name="alert" size={18} />
          <p>{t(home.identityError === 'unsupported' ? 'mobile.identity.unsupported' : 'mobile.identity.storage')}</p>
        </div>
      ) : null}

      <section className="m-card m-id">
        <div className="m-id__label">{t('mobile.myId.label')}</div>
        <div className="m-id__value" data-testid="my-id">
          {home.id ? formatDeviceId(home.id) : t('mobile.myId.pending')}
        </div>
        <div className="m-status" data-testid="device-status" data-state={home.server.state}>
          <span className="m-status__dot" aria-hidden="true" />
          <span>{t(STATUS[home.server.state])}</span>
          {home.server.state === 'connecting' || home.server.state === 'offline' || home.server.state === 'replaced' ? (
            <button type="button" className="btn btn--link" onClick={() => core.home.reconnect()}>
              {t('mobile.status.retry')}
            </button>
          ) : null}
        </div>
        {home.server.error && !online ? (
          <p className="m-id__error" role="status" data-testid="server-error">
            {t(SERVER_ERROR[home.server.error])}
          </p>
        ) : null}
        <p className="m-hint">{t('mobile.myId.hint')}</p>
      </section>

      <section className="m-card">
        <h2>{t('mobile.connect.title')}</h2>
        <form onSubmit={onConnect} noValidate>
          <label className="field">
            <span className="field__label">{t('mobile.connect.label')}</span>
            <input
              className="input m-remote"
              data-testid="remote-id"
              inputMode="numeric"
              autoComplete="off"
              enterKeyHint="go"
              placeholder="123 456 789"
              value={remote}
              aria-invalid={error ? true : undefined}
              onChange={(event) => {
                setRemote(groupDigits(event.target.value))
                setError(null)
              }}
            />
          </label>
          <button type="button" className="m-check" role="checkbox" aria-checked={viewOnly} data-testid="view-only" onClick={() => setViewOnly((value) => !value)}>
            <span className="m-check__box" aria-hidden="true">
              {viewOnly ? <Icon name="check" size={14} /> : null}
            </span>
            {t('mobile.connect.viewOnly')}
          </button>
          {error ? (
            <p className="field__error" role="alert" data-testid="connect-error">
              <Icon name="alert" />
              {error}
            </p>
          ) : null}
          <button type="submit" className="btn btn--primary btn--xl btn--block" data-testid="connect" disabled={!online || busy || remote.replace(/\D/g, '').length !== 9}>
            {busy ? t('mobile.connect.busy') : t('common.connect')}
          </button>
          <p className="m-hint">{t('mobile.connect.hint')}</p>
        </form>
      </section>

      {home.recents.length > 0 ? (
        <section className="m-card">
          <h2>{t('mobile.recents.title')}</h2>
          <ul className="m-recents" data-testid="recents">
            {home.recents.map((peer) => (
              <li key={peer.id}>
                <button type="button" className="m-recent" data-testid={`recent-${peer.id}`} disabled={!online || busy} onClick={() => connect(peer.id)}>
                  <Icon name="monitor" size={20} />
                  <span className="m-recent__text">
                    <strong>{formatDeviceId(peer.id)}</strong>
                    {peer.name ? <small>{t('mobile.recents.claimed', { name: peer.name })}</small> : null}
                  </span>
                </button>
                <button type="button" className="btn btn--ghost btn--icon is-muted" aria-label={t('mobile.recents.forget', { name: formatDeviceId(peer.id) })} onClick={() => forget(peer.id)}>
                  <Icon name="trash" />
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="m-card" data-attention={needsServer ? '1' : undefined}>
        <h2>{t('mobile.server.title')}</h2>
        <form onSubmit={onSaveServer} noValidate>
          <label className="field">
            <span className="field__label">{t('mobile.server.label')}</span>
            <input
              className="input"
              data-testid="server-url"
              inputMode="url"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              autoComplete="off"
              placeholder={t('mobile.server.placeholder')}
              value={serverValue}
              aria-invalid={serverError ? true : undefined}
              onChange={(event) => {
                setServerDraft(event.target.value)
                setServerError(false)
              }}
            />
          </label>
          {serverError ? (
            <p className="field__error" role="alert" data-testid="server-invalid">
              <Icon name="alert" />
              {t('mobile.server.invalid')}
            </p>
          ) : null}
          <button type="submit" className="btn btn--secondary btn--lg btn--block" data-testid="server-save">
            {t('mobile.server.save')}
          </button>
          <p className="m-hint">{t('mobile.server.hint')}</p>
          {/^ws:/i.test(serverValue.trim()) ? <p className="m-hint">{t('mobile.server.cleartext')}</p> : null}
        </form>
      </section>

      <footer className="m-home__foot">
        {home.fingerprint ? (
          <p>
            {t('mobile.fingerprint.label')}: <code data-testid="my-fingerprint">{home.fingerprint}</code>
          </p>
        ) : null}
        <p>GalmaDesk {__GALMADESK_VERSION__}</p>
      </footer>
    </div>
  )
}
