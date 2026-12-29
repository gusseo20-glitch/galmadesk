/**
 * The session screen of the phone: the same states and cards as the desktop viewer window (they are
 * the desktop components), around a touch stage, a compact bar, the on-screen keyboard and the chat.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { ViewerInit, ViewerState } from '@shared/ipc'
import { CAPABILITY, formatDeviceId, type AuthMode, type InputMessage, type Permissions } from '@shared/protocol'
import { createViewerConnection } from '../../../src/renderer/rtc'
import type { ViewerConnection } from '../../../src/renderer/rtc/types'
import { Icon } from '../../../src/renderer/shared/icons'
import { useI18n } from '../../../src/renderer/session/i18n'
import { planCombo, splitText } from '../../../src/renderer/session/keyboard/logic'
import { claimedName, connectErrorKey, describeOutcome, nextWant, peerTitle, screenFor, type AuthView } from '../../../src/renderer/session/model'
import { ChatPanel } from '../../../src/renderer/session/panels/ChatPanel'
import { ConnectingCard, EndedCard, KeyChangedCard, PasswordCard, ReconnectingCard, WaitingCard, type SessionSummaryData } from '../../../src/renderer/session/ui/StateCards'
import { Toasts, useToasts } from '../../../src/renderer/session/ui/Toasts'
import { useConnection } from '../../../src/renderer/session/useConnection'
import type { TouchMode } from '../engine/storage'
import type { MobileCore } from '../engine/viewer-core'
import type { BackHandler } from './App'
import { FILLER, NO_MODS, RESET_LENGTH, anyMod, diffValue, editsToInput, keyPress, modifierTap, type StickyMods } from './softkeys'
import { TouchStage, type TouchStageHandle } from './TouchStage'

const NO_PERMISSIONS: Permissions = { control: false, clipboard: false, files: false }

/** Keys a hardware keyboard (or the Enter of an on-screen one) delivers as real key events. */
const DIRECT_KEYS: ReadonlySet<string> = new Set(['Enter', 'Backspace', 'Tab', 'Escape', 'Delete', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'])

interface SessionProps {
  core: MobileCore
  touchMode: TouchMode
  back: RefObject<BackHandler | null>
}

export function Session({ core, touchMode, back }: SessionProps) {
  const bridge = core.bridge
  const [init, setInit] = useState<ViewerInit | null>(null)
  const [state, setState] = useState<ViewerState | null>(null)
  const [connection, setConnection] = useState<ViewerConnection | null>(null)
  const live = useRef<{ connection: ViewerConnection | null; attempt: number }>({ connection: null, attempt: 0 })
  const initRef = useRef<ViewerInit | null>(null)
  const pendingState = useRef<ViewerState | null>(null)
  const want = useRef<AuthMode>('interactive')

  const dropConnection = useCallback((): void => {
    const current = live.current
    if (current.connection) {
      current.connection.close()
      current.connection = null
      setConnection(null)
    }
  }, [])

  /** Synchronous: the connection must exist before the core releases the host's offer. */
  const applyState = useCallback(
    (next: ViewerState): void => {
      const boot = initRef.current
      if (!boot) {
        pendingState.current = next
        return
      }
      want.current = nextWant(want.current, next)
      const current = live.current
      if (current.connection && (next.attempt !== current.attempt || next.phase === 'requesting' || next.phase === 'awaiting-auth' || next.phase === 'authorizing')) dropConnection()
      if (next.phase === 'negotiating' && current.connection === null) {
        const created = createViewerConnection({ bridge, sessionId: next.sessionId, prefs: boot.prefs, platform: boot.self.platform, viewOnly: next.viewOnly })
        // The phone's clipboard is not shared in this version.
        created.setClipboardSync(false)
        current.connection = created
        current.attempt = next.attempt
        setConnection(created)
        created.start()
      }
      setState(next)
    },
    [bridge, dropConnection]
  )

  useEffect(() => {
    let alive = true
    const off = bridge.on('viewer:state', (next) => applyState(next))
    void bridge.invoke('viewer:getInit').then(
      (value) => {
        if (!alive) return
        initRef.current = value
        setInit(value)
        const newer = pendingState.current
        pendingState.current = null
        applyState(newer ?? value.state)
      },
      () => undefined
    )
    return () => {
      alive = false
      off()
      dropConnection()
    }
  }, [bridge, applyState, dropConnection])

  if (!init || !state) return <div className="viewer m-session" data-phase="loading" />
  return <SessionView core={core} state={state} connection={connection} want={want} dropConnection={dropConnection} touchMode={touchMode} back={back} />
}

interface SessionViewProps {
  core: MobileCore
  state: ViewerState
  connection: ViewerConnection | null
  want: { current: AuthMode }
  dropConnection: () => void
  touchMode: TouchMode
  back: RefObject<BackHandler | null>
}

function SessionView({ core, state, connection, want, dropConnection, touchMode, back }: SessionViewProps) {
  const bridge = core.bridge
  const { t } = useI18n()
  useConnection(connection)

  const stageRef = useRef<TouchStageHandle>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const [chatOpen, setChatOpen] = useState(false)
  const [unread, setUnread] = useState(0)
  const [keyboardOpen, setKeyboardOpen] = useState(false)
  const [mods, setMods] = useState<StickyMods>(NO_MODS)
  const [zoomed, setZoomed] = useState(false)
  const [authChoice, setAuthChoice] = useState<{ attempt: number; view: AuthView } | null>(null)
  const [retry, setRetry] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null })
  const [submitFailed, setSubmitFailed] = useState(false)
  const [, rerender] = useState(0)
  const { toasts, push: toast } = useToasts()

  const name = peerTitle(state.peer)
  const claimed = claimedName(state.peer)
  const status = connection?.state.status ?? null
  const screen = screenFor(state, connection ? { status: connection.state.status, hasVideo: connection.state.hasVideo } : null, authChoice && authChoice.attempt === state.attempt ? authChoice.view : null)
  const isLive = screen.live
  const remote = connection?.remote ?? null
  const permissions = connection?.permissions ?? NO_PERMISSIONS
  const capabilities = remote?.capabilities ?? []
  const hostCanInject = capabilities.includes(CAPABILITY.input)
  const canControl = isLive && !state.viewOnly && permissions.control && hostCanInject

  const latest = useRef({ connection, chatOpen, keyboardOpen, mods, state, capabilities })
  useLayoutEffect(() => {
    latest.current = { connection, chatOpen, keyboardOpen, mods, state, capabilities }
  })

  useEffect(() => {
    document.title = t('viewer.windowTitle', { name, id: formatDeviceId(state.peer.id) })
  }, [t, name, state.peer.id])

  const end = useCallback((): void => {
    void bridge.invoke('viewer:end').catch(() => undefined)
  }, [bridge])
  const send = useCallback((message: InputMessage): void => latest.current.connection?.sendInput(message), [])

  // ---- chat ----
  useEffect(() => {
    if (!connection) return
    return connection.on('chat', (message) => {
      if (message.from === 'remote' && !latest.current.chatOpen) setUnread((count) => count + 1)
    })
  }, [connection])
  useEffect(() => {
    if (!isLive) {
      setChatOpen(false)
      setKeyboardOpen(false)
      setMods(NO_MODS)
      setZoomed(false)
    }
  }, [isLive])

  // ---- on-screen keyboard ----
  const fieldValue = useRef(FILLER)
  const composing = useRef(false)
  const resetField = useCallback((): void => {
    const field = inputRef.current
    if (!field) return
    field.value = FILLER
    fieldValue.current = FILLER
    field.setSelectionRange(FILLER.length, FILLER.length)
  }, [])
  const openKeyboard = (): void => {
    const field = inputRef.current
    if (!field) return
    resetField()
    field.focus({ preventScroll: true })
  }
  const closeKeyboard = (): void => inputRef.current?.blur()
  const onFieldInput = (): void => {
    const field = inputRef.current
    if (!field) return
    const next = field.value
    const edits = diffValue(fieldValue.current, next)
    fieldValue.current = next
    const { messages, usedMods } = editsToInput(edits, latest.current.mods, splitText)
    for (const message of messages) send(message)
    if (usedMods) setMods(NO_MODS)
    // back to the filler when it is safe: never while the keyboard is composing a word
    if (!composing.current && (next.length > RESET_LENGTH || next.length < FILLER.length || next.includes('\n'))) resetField()
  }
  const pressKey = (code: string): void => {
    for (const message of keyPress(code, latest.current.mods)) send(message)
    if (anyMod(latest.current.mods)) setMods(NO_MODS)
  }
  /** First tap arms the modifier for the next key; a second tap sends the modifier alone (Win opens the menu). */
  const toggleMod = (which: keyof StickyMods): void => {
    if (latest.current.mods[which]) {
      for (const message of modifierTap(which)) send(message)
      setMods({ ...latest.current.mods, [which]: false })
    } else setMods({ ...latest.current.mods, [which]: true })
  }
  const sendCtrlAltDel = (): void => {
    const plan = planCombo('ctrl-alt-del', latest.current.capabilities)
    if (plan.kind === 'action') {
      latest.current.connection?.releaseAll()
      latest.current.connection?.sendAction(plan.name)
    } else for (const message of plan.messages) send(message)
    setMods(NO_MODS)
  }

  // ---- touch mode ----
  const switchMode = (): void => {
    const next: TouchMode = touchMode === 'direct' ? 'trackpad' : 'direct'
    core.home.setTouchMode(next)
    toast(t(next === 'direct' ? 'mobile.session.modeChanged.direct' : 'mobile.session.modeChanged.trackpad'), 'pointer')
  }

  // ---- Android back button ----
  useEffect(() => {
    back.current = () => {
      const now = latest.current
      if (now.chatOpen) setChatOpen(false)
      else if (now.keyboardOpen) inputRef.current?.blur()
      else if (now.state.phase === 'ended') void bridge.invoke('viewer:end').catch(() => undefined)
      // a live session is never left by accident: it ends with the Desconectar button
      return true
    }
    return () => {
      back.current = null
    }
  }, [back, bridge])

  // ---- the app goes to the background: nothing stays pressed on the other computer ----
  useEffect(() => {
    const onHidden = (): void => {
      if (document.visibilityState === 'hidden') latest.current.connection?.releaseAll()
    }
    document.addEventListener('visibilitychange', onHidden)
    return () => document.removeEventListener('visibilitychange', onHidden)
  }, [])

  // ---- retry ----
  useEffect(() => {
    setRetry({ busy: false, error: null })
    if (state.phase !== 'awaiting-auth') setSubmitFailed(false)
  }, [state.attempt, state.phase])
  const startRetry = (trustNewKey: boolean): void => {
    if (retry.busy) return
    setRetry({ busy: true, error: null })
    dropConnection()
    setUnread(0)
    void bridge.invoke('viewer:retry', { want: want.current, trustNewKey }).then(
      (result) => setRetry({ busy: false, error: result.ok ? null : t(connectErrorKey(result.error), { name }) }),
      () => setRetry({ busy: false, error: t('errors.unknown') })
    )
  }

  const summary = useRef<SessionSummaryData | null>(null)
  if (state.phase === 'ended') {
    if (summary.current === null && state.connectedAt !== null) summary.current = { durationMs: Math.max(0, state.endedAt - state.connectedAt), sent: 0, received: 0, route: connection?.stats?.route ?? null }
  } else summary.current = null

  const note = !isLive ? null : state.viewOnly ? t('viewer.viewOnlyLocal') : !hostCanInject ? t('viewer.viewOnlyNoInput', { name }) : !permissions.control ? t('viewer.viewOnly', { name }) : null

  let card = null
  switch (screen.card) {
    case 'connecting':
      card = <ConnectingCard name={name} idText={null} claimed={claimed} step={screen.step} onCancel={end} />
      break
    case 'waiting':
      if (state.phase === 'awaiting-auth') {
        card = (
          <WaitingCard
            key={state.attempt}
            name={name}
            claimed={claimed}
            sas={state.sas}
            expiresAt={state.expiresAt}
            offersPassword={state.offers.password}
            onCancel={end}
            onUsePassword={() => setAuthChoice({ attempt: state.attempt, view: 'password' })}
          />
        )
      }
      break
    case 'password': {
      const awaiting = state.phase === 'awaiting-auth' ? state : null
      card = (
        <PasswordCard
          key={state.attempt}
          name={name}
          prompt={awaiting ? awaiting.password : { status: 'checking', attemptsLeft: null, retryAt: null, usedSaved: false }}
          checking={state.phase === 'authorizing'}
          submitError={submitFailed ? t('errors.unknown') : null}
          canAskInstead={awaiting !== null && awaiting.hostDialog && awaiting.offers.interactive}
          passwordOnly={awaiting !== null && !awaiting.offers.interactive}
          onSubmit={(password) => {
            want.current = 'password'
            setSubmitFailed(false)
            // the phone never keeps passwords: `remember` is always false here
            void bridge.invoke('viewer:submitPassword', { password, remember: false }).catch(() => setSubmitFailed(true))
          }}
          onCancel={end}
          onAskInstead={() => setAuthChoice({ attempt: state.attempt, view: 'waiting' })}
        />
      )
      break
    }
    case 'reconnecting':
      if (state.phase === 'reconnecting') card = <ReconnectingCard name={name} deadline={state.deadline} onDisconnect={end} />
      break
    case 'ended':
      if (state.phase === 'ended' && state.outcome.kind !== 'identity-changed') {
        card = (
          <EndedCard
            key={`${state.attempt}:${state.endedAt}`}
            name={name}
            outcome={state.outcome}
            view={describeOutcome(state.outcome, state.connectedAt !== null)}
            summary={summary.current}
            canRetry={state.canRetry}
            busy={retry.busy}
            retryError={retry.error}
            onClose={end}
            onRetry={() => startRetry(false)}
          />
        )
      }
      break
    case 'key-changed':
      if (state.phase === 'ended' && state.outcome.kind === 'identity-changed') {
        card = <KeyChangedCard name={name} outcome={state.outcome} canRetry={state.canRetry} busy={retry.busy} retryError={retry.error} onAbort={end} onTrust={() => startRetry(true)} />
      }
      break
    case null:
      break
  }

  /** Buttons of the bars must not take the focus away from the hidden text field (the keyboard would close). */
  const keepFocus = { onMouseDown: (event: { preventDefault(): void }) => event.preventDefault(), tabIndex: -1 }
  const keyButton = (code: string, labelKey: Parameters<typeof t>[0], content: string, testId: string) => (
    <button type="button" className="m-key" {...keepFocus} aria-label={t(labelKey)} data-testid={testId} onClick={() => pressKey(code)}>
      {content}
    </button>
  )
  const modButton = (which: keyof StickyMods, labelKey: Parameters<typeof t>[0]) => (
    <button type="button" className="m-key" {...keepFocus} aria-pressed={mods[which]} data-testid={`key-${which}`} onClick={() => toggleMod(which)}>
      {t(labelKey)}
    </button>
  )

  return (
    <div
      className="viewer m-session"
      data-testid="viewer-root"
      data-phase={state.phase}
      data-connection={status ?? 'none'}
      data-video={isLive ? '1' : '0'}
      data-control={canControl ? '1' : '0'}
      data-card={screen.card ?? 'none'}
      data-keyboard={keyboardOpen ? 'open' : 'closed'}
      data-touch-mode={touchMode}
    >
      {isLive ? (
        <header className="m-bar" data-testid="session-bar">
          <div className="m-bar__peer">
            <strong>{name}</strong>
            <small data-testid="viewer-sas-bar">{t('mobile.session.code', { code: 'sas' in state ? state.sas : '' })}</small>
          </div>
          {canControl ? (
            <>
              <button
                type="button"
                className="m-bar__btn"
                {...keepFocus}
                aria-pressed={keyboardOpen}
                aria-label={t(keyboardOpen ? 'mobile.session.hideKeyboard' : 'mobile.session.keyboard')}
                data-testid="toggle-keyboard"
                onClick={() => (keyboardOpen ? closeKeyboard() : openKeyboard())}
              >
                <Icon name="keyboard" size={20} />
              </button>
              <button
                type="button"
                className="m-bar__btn"
                {...keepFocus}
                aria-pressed={touchMode === 'trackpad'}
                aria-label={t(touchMode === 'direct' ? 'mobile.session.mode.trackpad' : 'mobile.session.mode.direct')}
                data-testid="toggle-touch-mode"
                onClick={switchMode}
              >
                <Icon name="pointer" size={20} />
              </button>
            </>
          ) : null}
          {zoomed ? (
            <button type="button" className="m-bar__btn" {...keepFocus} aria-label={t('mobile.session.zoomReset')} data-testid="zoom-reset" onClick={() => stageRef.current?.resetZoom()}>
              <Icon name="fit" size={20} />
            </button>
          ) : null}
          <button
            type="button"
            className="m-bar__btn"
            aria-label={t('mobile.session.chat')}
            data-testid="toggle-chat"
            data-unread={unread}
            onClick={() => {
              setChatOpen(true)
              setUnread(0)
            }}
          >
            <Icon name="chat" size={20} />
            {unread > 0 ? <span className="m-bar__badge">{unread > 9 ? '9+' : unread}</span> : null}
          </button>
          <button type="button" className="m-bar__btn m-bar__btn--danger" aria-label={t('mobile.session.disconnect')} data-testid="viewer-end" onClick={end}>
            <Icon name="exit" size={20} />
          </button>
        </header>
      ) : null}

      <main className="stage m-main">
        <TouchStage
          ref={stageRef}
          stream={connection?.stream ?? null}
          showVideo={screen.showVideo}
          frozen={screen.frozen}
          canControl={canControl}
          mode={touchMode}
          displayId={remote?.currentDisplay ?? null}
          label={t('viewer.remoteScreenLabel', { name })}
          send={send}
          onZoomed={setZoomed}
        />
        {note ? (
          <div className="note" role="status" data-testid="viewer-view-only">
            <Icon name="eye" />
            {note}
          </div>
        ) : null}
        {card}
        <Toasts toasts={toasts} />
      </main>

      {/* Always in the page while the session can be controlled: the keyboard can only be opened from a tap. */}
      <textarea
        ref={inputRef}
        className="m-softinput"
        data-testid="soft-input"
        aria-label={t('mobile.session.typeHere')}
        defaultValue={FILLER}
        rows={1}
        autoCapitalize="none"
        autoCorrect="off"
        autoComplete="off"
        spellCheck={false}
        enterKeyHint="enter"
        disabled={!canControl}
        onFocus={() => setKeyboardOpen(true)}
        onBlur={() => {
          setKeyboardOpen(false)
          setMods(NO_MODS)
        }}
        onInput={onFieldInput}
        onCompositionStart={() => {
          composing.current = true
        }}
        onCompositionEnd={() => {
          composing.current = false
          if (fieldValue.current.length > RESET_LENGTH || fieldValue.current.length < FILLER.length) resetField()
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || !DIRECT_KEYS.has(event.key)) return
          event.preventDefault()
          pressKey(event.key === 'Enter' ? 'Enter' : event.code || event.key)
        }}
        onPaste={(event) => event.preventDefault()}
      />

      {isLive && canControl && keyboardOpen ? (
        <div className="m-keys" role="toolbar" aria-label={t('mobile.keys.bar')} data-testid="keys-bar">
          {keyButton('Escape', 'mobile.keys.esc', t('mobile.keys.esc'), 'key-esc')}
          {keyButton('Tab', 'mobile.keys.tab', t('mobile.keys.tab'), 'key-tab')}
          {modButton('ctrl', 'mobile.keys.ctrl')}
          {modButton('alt', 'mobile.keys.alt')}
          {modButton('meta', 'mobile.keys.win')}
          {keyButton('ArrowLeft', 'mobile.keys.left', '←', 'key-left')}
          {keyButton('ArrowUp', 'mobile.keys.up', '↑', 'key-up')}
          {keyButton('ArrowDown', 'mobile.keys.down', '↓', 'key-down')}
          {keyButton('ArrowRight', 'mobile.keys.right', '→', 'key-right')}
          {keyButton('Delete', 'mobile.keys.del', t('mobile.keys.del'), 'key-del')}
          <button type="button" className="m-key m-key--wide" {...keepFocus} data-testid="key-cad" onClick={sendCtrlAltDel}>
            {t('mobile.keys.cad')}
          </button>
        </div>
      ) : null}

      {isLive && chatOpen ? (
        <div className="m-sheet">
          <ChatPanel
            name={name}
            messages={connection?.chat ?? []}
            startedAt={'connectedAt' in state ? state.connectedAt : null}
            canSend={status === 'open'}
            onSend={(text) => {
              const sent = connection?.sendChat(text) ?? null
              if (sent) rerender((n) => n + 1)
              return sent !== null
            }}
            onClose={() => setChatOpen(false)}
          />
        </div>
      ) : null}
    </div>
  )
}
