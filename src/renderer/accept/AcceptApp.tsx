/**
 * Root component of the incoming-request dialog (accept.html, 440 x 540, frameless, always on top).
 *
 * Consent hygiene implemented here (and enforced again in main):
 *  - "Rechazar" is on the left and has the initial focus; "Aceptar" is on the right, never focused
 *    by default and ignores clicks and keys until `request.armedAt`;
 *  - Esc and the close button reject; Intro only activates the focused button; accepting from the
 *    keyboard without tabbing needs Ctrl/Cmd+Intro;
 *  - an unknown device is titled by its SIGNED id, its self-reported name appears quoted below;
 *  - after an identity-key change everything except viewing starts off and accepting is the
 *    secondary action.
 */
import { useEffect, useRef, useState } from 'react'
import type { GalmaBridge, IncomingRequest } from '@shared/ipc'
import { PERMISSION_NAMES, formatDeviceId, type PermissionName, type Permissions } from '@shared/protocol'
import { AppRoot } from '../shared/app/AppRoot'
import { useBridge } from '../shared/bridge/context'
import { Avatar, Banner, Button, Checkbox, Icon, IconButton, Logo, Switch, type IconName } from '../shared/components'
import { useNow } from '../shared/hooks/useNow'
import { useRetain, useStore } from '../shared/hooks/useStore'
import { useLang, useT } from '../shared/i18n/I18nProvider'
import { cx } from '../shared/lib/cx'
import { isArmed, remainingFraction, remainingSeconds, shouldAnnounceCountdown } from '../shared/lib/countdown'
import { spokenDigits } from '../shared/lib/device-id'
import { formatWhen } from '../shared/lib/time'
import { createAcceptStore, type AcceptStore } from './accept-store'
import './accept.css'

export interface AcceptAppProps {
  /** Defaults to `window.galma`. */
  bridge?: GalmaBridge
}

export function AcceptApp({ bridge }: AcceptAppProps) {
  return (
    <AppRoot bridge={bridge}>
      <AcceptWindow />
    </AppRoot>
  )
}

function AcceptWindow() {
  const bridge = useBridge()
  const [store] = useState(() => createAcceptStore(bridge))
  useRetain(store)
  const view = useStore(store)
  if (view.status !== 'ready') return null
  return <AcceptDialog key={view.request.sessionId} store={store} request={view.request} phase={view.phase} sending={view.sending} />
}

const PERMISSION_ICONS: Record<PermissionName, IconName> = { control: 'pointer', clipboard: 'clipboard', files: 'folder' }

/**
 * Optional extra the dialog can show when main provides it (not part of the frozen contract yet):
 * when this viewer last connected to this device.
 */
type RequestWithHistory = IncomingRequest

interface AcceptDialogProps {
  store: AcceptStore
  request: IncomingRequest
  phase: 'pending' | 'cancelled' | 'expired' | 'authorized' | 'answered'
  sending: boolean
}

function AcceptDialog({ store, request, phase, sending }: AcceptDialogProps) {
  const t = useT()
  const lang = useLang()
  const pending = phase === 'pending'
  const now = useNow(250, pending)
  const [permissions, setPermissions] = useState<Permissions>(request.permissions)
  const [remember, setRemember] = useState(request.canRemember)
  const reject = useRef<HTMLButtonElement>(null)
  const announced = useRef<number | null>(null)
  const [announcement, setAnnouncement] = useState('')

  const keyChanged = request.trust === 'key-changed'
  const known = request.trust === 'known'
  const viewer = request.viewer
  const idText = formatDeviceId(viewer.id)
  const hasAlias = viewer.alias !== null && viewer.alias.trim() !== ''
  const title = hasAlias ? (viewer.alias as string) : idText
  const seconds = remainingSeconds(request.expiresAt, now)
  const armed = isArmed(request.armedAt, now)
  const canAccept = pending && armed && !sending
  const lastConnectedAt = (request as RequestWithHistory).lastConnectedAt ?? null

  useEffect(() => {
    document.title = `${t('incoming.title')} · ${t('app.name')}`
  }, [t])

  useEffect(() => {
    reject.current?.focus()
  }, [])

  // announce the countdown when it starts and once more at ten seconds, never every second
  useEffect(() => {
    if (!pending) return
    if (shouldAnnounceCountdown(announced.current, seconds)) setAnnouncement(t('incoming.countdown', { seconds }))
    announced.current = seconds
  }, [pending, seconds, t])

  const respond = (accept: boolean): void => {
    if (accept && !canAccept) return
    void store.respond(accept, permissions, remember)
  }
  const respondRef = useRef(respond)
  respondRef.current = respond

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        respondRef.current(false)
      } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.repeat) {
        event.preventDefault()
        respondRef.current(true)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  // "… en 22 s": the number (and its unit) is emphasised, the sentence comes from the copy table
  const countdownText = t('incoming.countdown', { seconds: '\u0001' }).split('\u0001')

  const closedMessage =
    phase === 'cancelled' ? t('incoming.cancelled', { name: title }) : phase === 'expired' ? t('incoming.expired') : phase === 'authorized' ? t('incoming.authorized', { name: title }) : null

  return (
    <div className="win" role="alertdialog" aria-modal="true" aria-labelledby="in-title" aria-describedby="in-desc" data-trust={request.trust} data-phase={phase} data-testid="accept-dialog">
      <div className={cx('countdown-bar', keyChanged && 'countdown-bar--danger')} aria-hidden="true">
        <i style={{ width: `${(pending ? remainingFraction(request.receivedAt, request.expiresAt, now) : 0) * 100}%` }} />
      </div>

      <header className="win__head">
        <Logo size={18} />
        <span className="win__title" id="in-title">
          {t('incoming.title')}
        </span>
        <IconButton icon="x" label={t('incoming.rejectAndClose')} data-testid="accept-close" onClick={() => respond(false)} />
      </header>

      <section className="who">
        <Avatar size="lg" icon={keyChanged ? 'shield-alert' : viewer.platform === 'darwin' ? 'laptop' : 'monitor'} tone={keyChanged ? 'danger' : known ? 'brand' : undefined} />
        <div className="truncate">
          {hasAlias ? (
            <>
              <div className="who__name truncate" data-testid="who-name">
                {title}
              </div>
              <div className="who__sub">
                <span className="id selectable" aria-label={spokenDigits(viewer.id)}>
                  {idText}
                </span>
              </div>
            </>
          ) : (
            <>
              <div className="who__name id selectable" data-testid="who-name" aria-label={spokenDigits(viewer.id)}>
                {idText}
              </div>
              {viewer.name ? (
                <div className="who__sub truncate" data-testid="who-claims">
                  {t('incoming.claimsName', { name: viewer.name })}
                </div>
              ) : null}
            </>
          )}
        </div>
      </section>

      <div className="trust">
        {keyChanged ? (
          <Banner tone="danger" icon="shield-alert">
            <b>{t('incoming.trust.keyChanged.title')}</b> {t('incoming.trust.keyChanged.body')}
          </Banner>
        ) : known ? (
          <Banner tone="success" icon="shield-check">
            <b>{t('incoming.trust.known.title')}</b>
            {lastConnectedAt !== null ? ` ${t('incoming.trust.known.body', { when: formatWhen(lastConnectedAt, now, lang, t) })}` : null}
          </Banner>
        ) : (
          <Banner tone="warning" icon="alert">
            <b>{t('incoming.trust.unknown.title')}</b> {t('incoming.trust.unknown.body')}
          </Banner>
        )}
      </div>

      <p className="ask" id="in-desc">
        {t('incoming.ask')}
      </p>

      <ul className="perms">
        <li className="perm">
          <Icon name="eye" size={18} />
          <span className="perm__label">{t('permissions.view')}</span>
          <Switch label={t('permissions.view')} checked disabled title={t('settings.security.viewAlways')} />
        </li>
        {PERMISSION_NAMES.map((name) => {
          const unavailable = name === 'control' && !request.controlAvailable
          const on = permissions[name] && !unavailable
          return (
            <li className="perm" key={name} data-perm={name} data-off={on ? undefined : ''}>
              <Icon name={PERMISSION_ICONS[name]} size={18} />
              <span className="perm__label">{t(`permissions.${name}`)}</span>
              <Switch
                label={t(`permissions.${name}`)}
                checked={on}
                disabled={unavailable || !pending}
                title={unavailable ? t('incoming.controlUnavailable') : undefined}
                onChange={(checked) => setPermissions({ ...permissions, [name]: checked })}
              />
            </li>
          )
        })}
      </ul>

      {request.canRemember && !keyChanged ? (
        <div className="remember">
          <Checkbox checked={remember} onChange={setRemember} disabled={!pending}>
            {t('incoming.remember')}
          </Checkbox>
        </div>
      ) : null}

      <footer className="win__foot">
        <div className="sas" title={t('incoming.sas.hint')}>
          <Icon name="lock" />
          <span>{t('incoming.sas.label')}</span>
          <b className="sas__code num selectable" data-testid="sas" aria-label={spokenDigits(request.sas)}>
            {request.sas}
          </b>
        </div>
        {closedMessage ? (
          <div className="countdown" role="status" data-testid="accept-closed">
            <Icon name="info" />
            <span>{closedMessage}</span>
          </div>
        ) : (
          <div className="countdown" aria-live="off">
            <Icon name="clock" />
            <span data-testid="countdown">
              {countdownText[0]}
              <b className="num">
                {seconds}
                {countdownText[1]}
              </b>
            </span>
          </div>
        )}
        <span className="sr-only" role="status" aria-live="polite">
          {announcement}
        </span>
        <div className="actions">
          {/* same positions in every variant: left = Rechazar (default focus), right = Aceptar */}
          <Button ref={reject} variant={keyChanged ? 'danger' : 'secondary'} size="lg" disabled={!pending || sending} data-testid="reject" onClick={() => respond(false)}>
            {t('common.reject')}
          </Button>
          <Button variant={keyChanged ? 'secondary' : 'primary'} size="lg" aria-disabled={!canAccept || undefined} data-testid="accept" onClick={() => respond(true)}>
            {keyChanged ? t('incoming.acceptAnyway') : t('common.accept')}
          </Button>
        </div>
      </footer>
    </div>
  )
}
