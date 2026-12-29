/**
 * Root component of the host session indicator (indicator.html: 340 x 150, collapsed 340 x 44,
 * chat 340 x 420; frameless, always on top).
 *
 * There is no stealth mode: while somebody is connected this widget stays on screen. It can be
 * collapsed, never closed, and "Desconectar" is visible in every layout.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { CHAT_MAX_CHARS } from '@shared/constants'
import type { ChatMessage, GalmaBridge, IndicatorLayout } from '@shared/ipc'
import { PERMISSION_NAMES, formatDeviceId, type PermissionName } from '@shared/protocol'
import { AppRoot } from '../shared/app/AppRoot'
import { useBridge } from '../shared/bridge/context'
import { Avatar, Button, Icon, IconButton, StatusDot, type IconName } from '../shared/components'
import { useNow } from '../shared/hooks/useNow'
import { useRetain, useStore } from '../shared/hooks/useStore'
import { useLang, useT } from '../shared/i18n/I18nProvider'
import { cx } from '../shared/lib/cx'
import { formatElapsed } from '../shared/lib/countdown'
import { formatTime } from '../shared/lib/time'
import { createIndicatorStore, effectivePermissions, type HostSession, type IndicatorStore } from './indicator-store'
import './indicator.css'

export interface IndicatorAppProps {
  /** Defaults to `window.galma`. */
  bridge?: GalmaBridge
}

export function IndicatorApp({ bridge }: IndicatorAppProps) {
  return (
    <AppRoot bridge={bridge}>
      <IndicatorWindow />
    </AppRoot>
  )
}

function IndicatorWindow() {
  const bridge = useBridge()
  const [store] = useState(() => createIndicatorStore(bridge))
  useRetain(store)
  const view = useStore(store)
  if (view.status !== 'ready' || !view.session) return null
  return <Indicator store={store} session={view.session} chat={view.chat} layout={view.layout} controlAvailable={view.controlAvailable} unread={view.unread} />
}

const PERMISSION_ICONS: Record<PermissionName, IconName> = { control: 'pointer', clipboard: 'clipboard', files: 'folder' }

interface IndicatorProps {
  store: IndicatorStore
  session: HostSession
  chat: ChatMessage[]
  layout: IndicatorLayout
  controlAvailable: boolean
  unread: number
}

function Indicator({ store, session, chat, layout, controlAvailable, unread }: IndicatorProps) {
  const t = useT()
  const now = useNow(1000)
  const peer = session.peer
  const hasAlias = peer.alias !== null && peer.alias.trim() !== ''
  const name = hasAlias ? (peer.alias as string) : formatDeviceId(peer.id)
  const permissions = effectivePermissions(session.permissions, controlAvailable)
  const collapsed = layout === 'collapsed'
  const chatOpen = layout === 'chat'

  useEffect(() => {
    document.title = `${t('indicator.title')} · ${t('app.name')}`
  }, [t])

  const phaseLabel = session.phase === 'reconnecting' ? t('indicator.reconnecting') : session.phase === 'connected' ? t('indicator.title') : t('indicator.connecting')
  const elapsed = session.connectedAt !== null ? formatElapsed(now - session.connectedAt) : '0:00'

  const disconnect = (
    <Button variant="danger" size="sm" icon="exit" data-testid="disconnect" onClick={store.disconnect}>
      {t('common.disconnect')}
    </Button>
  )

  return (
    <div className="widget" role="region" aria-label={t('indicator.regionLabel')} data-layout={layout} data-testid="indicator" title={collapsed ? t('indicator.cannotClose') : undefined}>
      <div className="live-bar" aria-hidden="true" />

      {collapsed ? (
        <>
          <StatusDot status="session" />
          <div className="w-who">
            <div className="truncate">
              <div className={cx('w-who__name truncate', !hasAlias && 'id')}>{name}</div>
            </div>
          </div>
          <div className="w-foot">
            <IconButton icon="chevron-down" label={t('indicator.expand')} data-testid="expand" onClick={() => store.setLayout('expanded')} />
            {disconnect}
          </div>
        </>
      ) : (
        <>
          <div className="w-head">
            <span className="t-over" role="status">
              <StatusDot status="session" />
              {phaseLabel}
            </span>
            <span className="timer num" aria-label={t('indicator.elapsed')} data-testid="timer">
              {elapsed}
            </span>
            <IconButton icon="chevron-up" label={t('indicator.collapse')} data-testid="collapse" onClick={() => store.setLayout('collapsed')} />
          </div>

          <div className="w-who">
            <Avatar icon={peer.platform === 'darwin' ? 'laptop' : 'monitor'} />
            <div className="truncate">
              <div className={cx('w-who__name truncate', !hasAlias && 'id')} data-testid="peer-name">
                {name}
              </div>
              <div className="w-who__sub truncate">
                {hasAlias ? <span className="id">{formatDeviceId(peer.id)}</span> : peer.name ? <span>{t('common.quoted', { name: peer.name })}</span> : null}
                {hasAlias || peer.name ? ' · ' : null}
                <span data-testid="mode">{permissions.control ? t('indicator.mode.control') : t('indicator.mode.viewOnly')}</span>
              </div>
            </div>
          </div>

          {chatOpen ? <ChatPanel store={store} chat={chat} peerName={name} /> : null}

          <div className="w-foot">
            <div className="toggles" role="group" aria-label={t('indicator.permissions')}>
              <button type="button" className="tgl" aria-pressed="true" aria-disabled="true" aria-label={t('permissions.view')} title={t('settings.security.viewAlways')}>
                <Icon name="eye" size={18} />
              </button>
              {PERMISSION_NAMES.map((permission) => {
                const unavailable = permission === 'control' && !controlAvailable
                return (
                  <button
                    key={permission}
                    type="button"
                    className="tgl"
                    data-perm={permission}
                    aria-pressed={permissions[permission]}
                    aria-disabled={unavailable || undefined}
                    aria-label={t(`permissions.${permission}`)}
                    title={unavailable ? t('incoming.controlUnavailable') : t(`permissions.${permission}`)}
                    onClick={() => {
                      if (!unavailable) void store.setPermission(permission, !permissions[permission])
                    }}
                  >
                    <Icon name={PERMISSION_ICONS[permission]} size={18} />
                  </button>
                )
              })}
              <span className="toggles__sep" aria-hidden="true" />
              <button
                type="button"
                className="tgl tgl--plain"
                data-testid="chat-toggle"
                aria-expanded={chatOpen}
                aria-label={chatOpen ? t('viewer.chat.close') : unread > 0 ? t('viewer.toolbar.chatUnread', { count: unread }) : t('indicator.chat.open')}
                title={chatOpen ? t('viewer.chat.close') : t('indicator.chat.open')}
                onClick={() => store.setLayout(chatOpen ? 'expanded' : 'chat')}
              >
                <Icon name="chat" size={18} />
                {unread > 0 && !chatOpen ? <span className="tgl__badge" aria-hidden="true" /> : null}
              </button>
            </div>
            {disconnect}
          </div>
        </>
      )}
    </div>
  )
}

function ChatPanel({ store, chat, peerName }: { store: IndicatorStore; chat: ChatMessage[]; peerName: string }) {
  const t = useT()
  const lang = useLang()
  const [text, setText] = useState('')
  const [failed, setFailed] = useState(false)
  const [sending, setSending] = useState(false)
  const log = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)

  useLayoutEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight
  }, [chat.length])

  useEffect(() => {
    input.current?.focus()
  }, [])

  const send = (): void => {
    if (sending || text.trim() === '') return
    setSending(true)
    setFailed(false)
    void store
      .sendChat(text)
      .then((ok) => {
        if (ok) setText('')
        else setFailed(true)
      })
      .finally(() => {
        setSending(false)
        input.current?.focus()
      })
  }

  return (
    <div className="chat" data-testid="chat">
      <div className="chat__log scroll-y selectable" role="log" aria-label={t('viewer.chat.title')} ref={log}>
        {chat.length === 0 ? <p className="chat__empty">{t('indicator.chat.empty', { name: peerName })}</p> : null}
        {chat.map((message) => (
          <div key={`${message.from}:${message.id}`} className={cx('msg', message.from === 'local' ? 'msg--local' : 'msg--remote')}>
            <div className="msg__meta">
              {message.from === 'local' ? t('indicator.chat.you') : peerName} · {formatTime(message.ts, lang)}
            </div>
            <div className="msg__text">{message.text}</div>
          </div>
        ))}
      </div>
      {failed ? (
        <p className="field__error chat__error" role="alert">
          <Icon name="alert" />
          <span>{t('indicator.chat.sendFailed')}</span>
        </p>
      ) : null}
      <form
        className="chat__form"
        onSubmit={(event) => {
          event.preventDefault()
          send()
        }}
      >
        <textarea
          ref={input}
          className="input"
          data-testid="chat-input"
          rows={2}
          maxLength={CHAT_MAX_CHARS}
          placeholder={t('viewer.chat.placeholder')}
          aria-label={t('viewer.chat.placeholder')}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              send()
            } else if (event.key === 'Escape') {
              event.preventDefault()
              store.setLayout('expanded')
            }
          }}
        />
        <IconButton icon="send" size="md" muted={false} label={t('viewer.chat.send')} data-testid="chat-send" disabled={text.trim() === '' || sending} onClick={send} />
      </form>
    </div>
  )
}
