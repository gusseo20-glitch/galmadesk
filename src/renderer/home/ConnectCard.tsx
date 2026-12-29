import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from 'react'
import { formatDeviceId } from '@shared/protocol'
import { useIsMac } from '../shared/app/AppRoot'
import { useBridge } from '../shared/bridge/context'
import { Button, Card, Icon, IconButton, Keycap, isModalOpen } from '../shared/components'
import { useT } from '../shared/i18n/I18nProvider'
import { checkRemoteId, formatIdInput } from '../shared/lib/device-id'
import { connectErrorKey } from './connect-errors'
import { peerTitle, useDeviceStatus, usePeers } from './context'
import { homeStatus } from './main-store'

export interface ConnectCardHandle {
  /** Starts a connection to `id` as if it had been typed (used by the recents list). */
  connect(id: string, viewOnly: boolean): void
  focus(): void
}

function isTextTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
}

/** "Controlar otro equipo": the id field (3-3-3 grouping, paste, inline errors) and the only primary button of Home. */
export function ConnectCard({ ref }: { ref?: Ref<ConnectCardHandle> }) {
  const t = useT()
  const bridge = useBridge()
  const isMac = useIsMac()
  const device = useDeviceStatus()
  const peers = usePeers()
  const status = homeStatus(device)
  const blocked = status === 'offline' || status === 'replaced' || status === 'unconfigured' || status === 'identity-error'

  const input = useRef<HTMLInputElement>(null)
  const caret = useRef<number | null>(null)
  const [value, setValue] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  // keep the caret next to the digit the user just typed after the value was re-grouped
  useLayoutEffect(() => {
    if (caret.current !== null && input.current && document.activeElement === input.current) {
      input.current.setSelectionRange(caret.current, caret.current)
    }
    caret.current = null
  }, [value])

  const nameOf = (id: string): string => {
    const peer = peers.find((entry) => entry.id === id)
    return peer ? peerTitle(peer, formatDeviceId) : formatDeviceId(id)
  }

  const start = (text: string, viewOnly: boolean): void => {
    if (busy) return
    const check = checkRemoteId(text, device.id)
    if (!check.ok) {
      setError(check.error === 'self' ? t('errors.idSelf') : t('errors.idIncomplete'))
      input.current?.focus()
      return
    }
    if (blocked) return
    setError(null)
    setBusy(true)
    const id = check.id
    bridge
      .invoke('connect:start', { id, viewOnly })
      .then(
        (result) => {
          if (result.ok) {
            setValue('')
            return
          }
          const known = peers.some((entry) => entry.id === id)
          setError(t(connectErrorKey(result.error, known), { name: nameOf(id) }))
        },
        () => setError(t('errors.unknown'))
      )
      .finally(() => setBusy(false))
  }

  const fill = (id: string): void => {
    setValue(formatDeviceId(id))
    setError(null)
    input.current?.focus()
  }

  const pasteFromClipboard = (): void => {
    bridge.invoke('system:readDeviceIdFromClipboard').then(
      (result) => {
        if (result.id) fill(result.id)
        else {
          setError(t('home.connect.clipboardEmpty'))
          input.current?.focus()
        }
      },
      () => undefined
    )
  }

  useImperativeHandle(ref, () => ({
    connect(id, viewOnly) {
      setValue(formatDeviceId(id))
      start(id, viewOnly)
    },
    focus: () => input.current?.focus()
  }))

  useEffect(() => {
    input.current?.focus()
  }, [])

  // Ctrl/Cmd+V outside a text field fills the id; Ctrl/Cmd+L focuses the field
  const pasteRef = useRef(pasteFromClipboard)
  pasteRef.current = pasteFromClipboard
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || isModalOpen()) return
      const key = event.key.toLowerCase()
      if (key === 'l') {
        event.preventDefault()
        input.current?.focus()
        input.current?.select()
      } else if (key === 'v' && !isTextTarget(event.target)) {
        event.preventDefault()
        pasteRef.current()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  const shownError = error ?? (blocked ? t('errors.noServer') : null)

  return (
    <Card as="section" className="panel connect" aria-labelledby="h-connect">
      <div className="panel__head">
        <h2 className="t-title" id="h-connect">
          {t('home.connect.title')}
        </h2>
      </div>
      <form
        className="panel__body"
        noValidate
        onSubmit={(event) => {
          event.preventDefault()
          start(value, false)
        }}
      >
        <label className="field__label" htmlFor="remote-id">
          {t('home.connect.label')}
        </label>
        <div className="connect-row">
          <div className="id-input">
            <input
              ref={input}
              className="input"
              id="remote-id"
              data-testid="remote-id"
              inputMode="numeric"
              autoComplete="off"
              spellCheck={false}
              placeholder={t('home.connect.placeholder')}
              value={value}
              aria-invalid={error !== null || undefined}
              aria-describedby={shownError ? 'connect-error' : 'connect-hint'}
              onChange={(event) => {
                const next = formatIdInput(event.target.value, event.target.selectionEnd ?? event.target.value.length)
                caret.current = next.caret
                setValue(next.value)
                setError(null)
              }}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && (value !== '' || error !== null)) {
                  event.preventDefault()
                  event.stopPropagation()
                  setValue('')
                  setError(null)
                }
              }}
            />
            <IconButton className="id-input__paste" icon="clipboard" label={t('home.connect.paste')} title={t('common.paste')} data-testid="paste-id" onClick={pasteFromClipboard} />
          </div>
          <Button variant="primary" size="xl" type="submit" iconEnd="arrow-right" iconSize={18} busy={busy} disabled={blocked} data-testid="connect">
            {t('common.connect')}
          </Button>
        </div>
        {shownError ? (
          <p className="field__error" id="connect-error" role="alert" data-testid="connect-error">
            <Icon name="alert" />
            <span>{shownError}</span>
          </p>
        ) : (
          <p className="connect-hint" id="connect-hint">
            {t('home.connect.hint')}
          </p>
        )}
      </form>
      <div className="panel__foot">
        <span className="shortcut">
          <Keycap>{isMac ? '⌘' : t('keys.ctrl')}</Keycap>
          <Keycap>V</Keycap>
          <span>{t('home.connect.shortcutPaste')}</span>
        </span>
        <span className="shortcut">
          <Keycap>{t('keys.enter')}</Keycap>
          <span>{t('home.connect.shortcutConnect')}</span>
        </span>
      </div>
    </Card>
  )
}
