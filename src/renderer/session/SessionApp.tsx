import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type DragEvent } from 'react'
import { isLang, type Lang } from '@shared/i18n'
import type { Appearance, GalmaBridge, PickedFile, ViewerInit, ViewerState } from '@shared/ipc'
import { CAPABILITY, formatDeviceId, type AuthMode, type FitMode, type InputMessage, type KeyboardMode, type Permissions, type QualityPreset } from '@shared/protocol'
import '../shared/styles/tokens.css'
import '../shared/styles/ui.css'
import './session.css'
import { Icon } from '../shared/icons'
import type { ViewerConnection, ViewerConnectionOptions } from '../rtc/types'
import { AutoHide } from './autohide'
import { I18nProvider, useI18n } from './i18n'
import { COMBO_CODES, matchLocalChord, planCombo, resolveKeyboardMode, type ComboId, type LocalCommand } from './keyboard/logic'
import { keyEventLike } from './keyboard/controller'
import {
  PERMISSION_LABEL,
  claimedName,
  connectErrorKey,
  countDone,
  describeOutcome,
  nextWant,
  peerTitle,
  permissionChanges,
  screenFor,
  type AuthView
} from './model'
import { ChatPanel } from './panels/ChatPanel'
import { FilesPanel } from './panels/FilesPanel'
import { Stage, type StageHandle } from './stage/Stage'
import { ConnectingCard, EndedCard, KeyChangedCard, PasswordCard, ReconnectingCard, WaitingCard, type SessionSummaryData } from './ui/StateCards'
import { Toasts, useToasts } from './ui/Toasts'
import { ConnectionFacts, Toolbar, chordKeys, type ConnectionInfo, type PanelId, type PopoverId, type ToolbarHandle } from './ui/Toolbar'
import { useConnection, useNow } from './useConnection'

/** Initial UI state, for previews and tests only. */
export interface SessionUiPreset {
  panel?: PanelId
  popover?: PopoverId
  pinned?: boolean
  toolbarHidden?: boolean
  stats?: boolean
  authView?: AuthView
  filesTab?: 'transfers' | 'remote'
}

export interface SessionAppProps {
  /** Defaults to `window.galma`. */
  bridge?: GalmaBridge
  /** `createViewerConnection` of src/renderer/rtc (or a fake). Called once per attempt, at `negotiating`. */
  createConnection: (options: ViewerConnectionOptions) => ViewerConnection
  initialUi?: SessionUiPreset
}

interface Boot {
  init: ViewerInit
  appearance: Appearance
  /** `AppInfo.e2e`: no animations, and the toolbar starts pinned so that a test can always reach it. */
  e2e: boolean
}

interface KeyboardLockApi {
  lock?: (codes?: string[]) => Promise<void>
  unlock?: () => void
}
const keyboardApi = (): KeyboardLockApi | undefined => (navigator as Navigator & { keyboard?: KeyboardLockApi }).keyboard

const NO_PERMISSIONS: Permissions = { control: false, clipboard: false, files: false }
/** Permission announcements this soon after the connection opens belong to the handshake. */
const INITIAL_PERMISSIONS_MS = 1000
/** Height of the strip along the top edge that brings the toolbar back. */
const TOOLBAR_EDGE_PX = 6

/** Root component of the viewer window (session.html). */
export function SessionApp({ bridge: bridgeProp, createConnection, initialUi }: SessionAppProps) {
  const bridge = bridgeProp ?? window.galma
  const [boot, setBoot] = useState<Boot | null>(null)
  const [state, setState] = useState<ViewerState | null>(null)
  const [connection, setConnection] = useState<ViewerConnection | null>(null)

  const live = useRef<{ connection: ViewerConnection | null; attempt: number }>({ connection: null, attempt: 0 })
  const bootRef = useRef<Boot | null>(null)
  const pendingState = useRef<ViewerState | null>(null)
  const want = useRef<AuthMode>('interactive')
  const prefsOverride = useRef<{ quality?: QualityPreset; fit?: FitMode; keyboardMode?: KeyboardMode }>({})
  const createRef = useRef(createConnection)
  useLayoutEffect(() => {
    createRef.current = createConnection
  })
  const dropConnection = useCallback((): void => {
    const current = live.current
    if (current.connection) {
      current.connection.close()
      current.connection = null
      setConnection(null)
    }
  }, [])

  /** The synchronous `viewer:state` handler: the connection must exist before the offer is released. */
  const applyState = useCallback(
    (next: ViewerState): void => {
      const bootNow = bootRef.current
      if (!bootNow) {
        pendingState.current = next
        return
      }
      want.current = nextWant(want.current, next)
      const current = live.current
      if (current.connection && (next.attempt !== current.attempt || next.phase === 'requesting' || next.phase === 'awaiting-auth' || next.phase === 'authorizing')) {
        dropConnection() // a new attempt: the old connection is of no use
      }
      if (next.phase === 'negotiating' && current.connection === null) {
        const created = createRef.current({
          bridge,
          sessionId: next.sessionId,
          prefs: { ...bootNow.init.prefs, ...prefsOverride.current },
          platform: bootNow.init.self.platform,
          viewOnly: next.viewOnly
        })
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
    // subscribe first, then ask for the initial state (main queues events until getInit is answered)
    const offState = bridge.on('viewer:state', (next) => applyState(next))
    const offAppearance = bridge.on('app:appearance', (appearance) => {
      if (bootRef.current) {
        bootRef.current = { ...bootRef.current, appearance }
        setBoot(bootRef.current)
      }
    })
    void Promise.all([bridge.invoke('app:getInfo'), bridge.invoke('viewer:getInit')]).then(([info, init]) => {
      if (!alive) return
      bootRef.current = { init, appearance: info.appearance, e2e: info.e2e === true }
      setBoot(bootRef.current)
      const newer = pendingState.current
      pendingState.current = null
      applyState(newer ?? init.state)
    })
    const onUnload = (): void => dropConnection()
    window.addEventListener('pagehide', onUnload)
    return () => {
      alive = false
      offState()
      offAppearance()
      window.removeEventListener('pagehide', onUnload)
      dropConnection()
    }
  }, [bridge, applyState, dropConnection])

  const theme = boot?.appearance.theme
  const language: Lang = boot && isLang(boot.appearance.language) ? boot.appearance.language : 'es'
  useEffect(() => {
    if (theme) document.documentElement.dataset['theme'] = theme
    document.documentElement.lang = language
  }, [theme, language])
  const e2e = boot?.e2e === true
  useEffect(() => {
    if (e2e) document.documentElement.dataset['e2e'] = '1'
  }, [e2e])

  if (!boot || !state) return <div className="viewer" data-phase="loading" />
  const ui: SessionUiPreset = boot.e2e ? { pinned: true, ...initialUi } : (initialUi ?? {})
  return (
    <I18nProvider lang={language}>
      <SessionView
        bridge={bridge}
        init={boot.init}
        state={state}
        connection={connection}
        want={want}
        prefsOverride={prefsOverride}
        dropConnection={dropConnection}
        initialUi={ui}
      />
    </I18nProvider>
  )
}

interface SessionViewProps {
  bridge: GalmaBridge
  init: ViewerInit
  state: ViewerState
  connection: ViewerConnection | null
  want: { current: AuthMode }
  prefsOverride: { current: { quality?: QualityPreset; fit?: FitMode; keyboardMode?: KeyboardMode } }
  dropConnection: () => void
  initialUi: SessionUiPreset
}

function SessionView({ bridge, init, state, connection, want, prefsOverride, dropConnection, initialUi }: SessionViewProps) {
  const { t } = useI18n()
  useConnection(connection)
  const [, rerender] = useReducer((n: number) => n + 1, 0)

  const rootRef = useRef<HTMLDivElement>(null)
  const stageBoxRef = useRef<HTMLElement>(null)
  const stageRef = useRef<StageHandle>(null)
  const toolbarRef = useRef<ToolbarHandle>(null)
  const panelRef = useRef<HTMLDivElement>(null)

  const [panel, setPanel] = useState<PanelId | null>(initialUi.panel ?? null)
  const [popover, setPopover] = useState<PopoverId | null>(initialUi.popover ?? null)
  const [pinned, setPinned] = useState(initialUi.pinned ?? false)
  const [toolbarVisible, setToolbarVisible] = useState(!initialUi.toolbarHidden)
  const [statsShown, setStatsShown] = useState(initialUi.stats ?? false)
  const [fit, setFit] = useState<FitMode>(init.prefs.fit)
  const [quality, setQuality] = useState<QualityPreset>(init.prefs.quality)
  const [keyboardSetting, setKeyboardSetting] = useState<KeyboardMode>(init.prefs.keyboardMode)
  const [clipboardOn, setClipboardOn] = useState(true)
  const [fullscreen, setFullscreen] = useState(false)
  const [authChoice, setAuthChoice] = useState<{ attempt: number; view: AuthView } | null>(initialUi.authView ? { attempt: state.attempt, view: initialUi.authView } : null)
  const [unread, setUnread] = useState(0)
  const [retry, setRetry] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null })
  const [dropping, setDropping] = useState(false)
  /** `viewer:submitPassword` itself failed (main refused the call): nothing was sent to the host. */
  const [submitFailed, setSubmitFailed] = useState(false)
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
  const keyboard = useMemo(
    () => resolveKeyboardMode(keyboardSetting, connection?.localKeyboardLayout ?? null, remote?.keyboardLayout ?? null),
    [keyboardSetting, connection, remote]
  )
  const now = useNow(isLive)
  const connectedAt = 'connectedAt' in state ? state.connectedAt : null

  // values the long-lived callbacks need
  const latest = useRef({ state, connection, panel, isLive, name, permissions, remote, fit, quality, statsShown, popover })
  useLayoutEffect(() => {
    latest.current = { state, connection, panel, isLive, name, permissions, remote, fit, quality, statsShown, popover }
  })

  // ---- window title ----
  useEffect(() => {
    document.title = t('viewer.windowTitle', { name, id: formatDeviceId(state.peer.id) })
  }, [t, name, state.peer.id])

  // ---- per-connection listeners ----
  const lastRoute = useRef<'direct' | 'relay' | null>(null)
  useEffect(() => {
    if (!connection) return
    lastRoute.current = connection.stats?.route ?? null
    // The host's first announcement (its `hello`) is not a change the user needs to hear about.
    let openedAt = connection.state.status === 'open' ? 0 : null
    const offs = [
      connection.on('state', (next) => {
        if (next.status === 'open' && openedAt === null) openedAt = Date.now()
      }),
      connection.on('permissions', (next, previous) => {
        if (!next.files && previous.files) setPanel((open) => (open === 'files' ? null : open))
        if (openedAt === null || Date.now() - openedAt < INITIAL_PERMISSIONS_MS) return
        for (const change of permissionChanges(previous, next)) {
          toast(t(change.granted ? 'viewer.permissionChanged.granted' : 'viewer.permissionChanged.revoked', { name: latest.current.name, permission: t(PERMISSION_LABEL[change.name]) }), change.granted ? 'check' : 'alert')
        }
      }),
      connection.on('chat', (message) => {
        if (message.from === 'remote' && latest.current.panel !== 'chat') setUnread((count) => count + 1)
      }),
      connection.on('stats', (stats) => {
        if (stats.route) lastRoute.current = stats.route
      })
    ]
    return () => {
      for (const off of offs) off()
    }
  }, [connection, t, toast])

  // ---- keyboard mode announced to the host; one notice when auto falls back to text ----
  const noticed = useRef<ViewerConnection | null>(null)
  useEffect(() => {
    if (!connection || status !== 'open') return
    connection.setKeyboardMode(keyboard.mode)
    if (keyboard.reason === 'different-layout' && noticed.current !== connection) {
      noticed.current = connection
      toast(t('viewer.keys.layoutDiffers'), 'keyboard')
    }
  }, [connection, status, keyboard.mode, keyboard.reason, t, toast])

  // ---- toolbar visibility ----
  const autoHide = useRef<AutoHide | null>(null)
  if (autoHide.current === null) autoHide.current = new AutoHide({ onChange: setToolbarVisible })
  const hide = autoHide.current
  useEffect(() => () => hide.dispose(), [hide])
  useEffect(() => {
    if (!isLive) return
    if (!initialUi.toolbarHidden) hide.poke()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLive, hide])
  useEffect(() => {
    if (pinned) hide.hold('pin')
    else hide.release('pin')
  }, [pinned, hide])
  useEffect(() => {
    if (popover !== null) hide.hold('menu')
    else hide.release('menu')
  }, [popover, hide])

  const onPointerActivity = useCallback(
    (clientY: number): void => {
      const top = stageBoxRef.current?.getBoundingClientRect().top ?? 0
      if (clientY - top <= TOOLBAR_EDGE_PX) hide.poke()
    },
    [hide]
  )

  // ---- fullscreen + keyboard lock ----
  useEffect(() => {
    const onChange = (): void => {
      const active = document.fullscreenElement !== null
      setFullscreen(active)
      if (!active) keyboardApi()?.unlock?.()
    }
    document.addEventListener('fullscreenchange', onChange)
    return () => document.removeEventListener('fullscreenchange', onChange)
  }, [])
  const toggleFullscreen = useCallback((): void => {
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined)
      return
    }
    const root = rootRef.current
    if (!root) return
    void root
      .requestFullscreen({ navigationUI: 'hide' })
      .then(async () => {
        // HTML fullscreen first, then the lock: only this combination delivers Alt+Tab and the system key
        await keyboardApi()?.lock?.()
        toast(t('viewer.fullscreenHint', { key: chordKeys('fullscreen', t).join(' + ') }), 'fullscreen')
        stageRef.current?.focus()
      })
      .catch(() => undefined)
  }, [t, toast])
  useEffect(() => {
    if (!isLive && document.fullscreenElement) void document.exitFullscreen().catch(() => undefined)
  }, [isLive])
  const startedFullscreen = useRef(false)
  useEffect(() => {
    if (isLive && init.prefs.startFullscreen && !startedFullscreen.current) {
      startedFullscreen.current = true
      toggleFullscreen() // refused by the browser without a user gesture: then the window simply stays as it is
    }
  }, [isLive, init.prefs.startFullscreen, toggleFullscreen])

  // ---- actions ----
  const end = useCallback((): void => {
    void bridge.invoke('viewer:end').catch(() => undefined)
  }, [bridge])

  const closePopover = useCallback((next: PopoverId | null, restoreFocus?: boolean): void => {
    setPopover(next)
    if (next === null && restoreFocus) stageRef.current?.focus()
  }, [])

  const togglePanel = useCallback((id: PanelId): void => {
    setPanel((open) => {
      const next = open === id ? null : id
      if (next === 'chat') setUnread(0)
      if (next === null) queueMicrotask(() => stageRef.current?.focus())
      return next
    })
  }, [])
  const closePanel = useCallback((): void => {
    setPanel(null)
    stageRef.current?.focus()
  }, [])

  const selectDisplay = useCallback((id: string): void => {
    const current = latest.current
    if (current.remote && id !== current.remote.currentDisplay) current.connection?.selectDisplay(id)
  }, [])

  const runCommand = useCallback(
    (command: LocalCommand): void => {
      const current = latest.current
      if (!current.isLive) return
      switch (command) {
        case 'fullscreen':
          toggleFullscreen()
          break
        case 'toolbar':
          hide.poke()
          queueMicrotask(() => toolbarRef.current?.focus())
          break
        case 'next-monitor': {
          const displays = current.remote?.displays ?? []
          if (displays.length > 1 && current.remote) {
            const index = displays.findIndex((display) => display.id === current.remote?.currentDisplay)
            const next = displays[(index + 1) % displays.length]
            if (next) selectDisplay(next.id)
          }
          break
        }
        case 'chat':
          togglePanel('chat')
          break
        case 'files':
          if (current.permissions.files || current.panel === 'files') togglePanel('files')
          else toast(t('viewer.toolbar.notAllowed', { name: current.name }), 'alert')
          break
        case 'info':
          hide.poke()
          setPopover((open) => (open === 'info' ? null : 'info'))
          break
        case 'stats':
          setStatsShown((shown) => !shown)
          break
        case 'disconnect':
          end()
          break
      }
    },
    [end, hide, selectDisplay, t, toast, toggleFullscreen, togglePanel]
  )

  // chord, F6 and Esc while the focus is NOT on the remote screen (there the stage handles the chord)
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!latest.current.isLive) return
      const command = matchLocalChord(keyEventLike(event))
      if (command !== null) {
        event.preventDefault()
        if (!event.repeat) runCommand(command)
        return
      }
      if (event.key === 'F6') {
        event.preventDefault()
        const active = document.activeElement
        if (toolbarRef.current?.contains(active)) {
          const target = panelRef.current?.querySelector<HTMLElement>('textarea, button, [tabindex]')
          if (target) target.focus()
          else stageRef.current?.focus()
        } else if (panelRef.current?.contains(active)) stageRef.current?.focus()
        else {
          hide.poke()
          toolbarRef.current?.focus()
        }
        return
      }
      if (event.key === 'Escape' && !event.defaultPrevented) {
        if (latest.current.popover !== null) closePopover(null, true)
        else if (toolbarRef.current?.contains(document.activeElement)) stageRef.current?.focus()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [runCommand, hide, closePopover])

  const send = useCallback((message: InputMessage): void => latest.current.connection?.sendInput(message), [])
  const sendReleaseAll = useCallback((): void => latest.current.connection?.releaseAll(), [])

  const sendCombo = useCallback((id: ComboId): void => {
    const current = latest.current
    const plan = planCombo(id, current.remote?.capabilities ?? [])
    if (plan.kind === 'action') {
      stageRef.current?.releaseAll()
      current.connection?.sendAction(plan.name)
    } else stageRef.current?.sendKeys(COMBO_CODES[id])
  }, [])

  const chooseQuality = (preset: QualityPreset): void => {
    setQuality(preset)
    prefsOverride.current.quality = preset
    connection?.setQuality(preset, init.prefs.fps)
  }
  const chooseFit = (next: FitMode): void => {
    setFit(next)
    prefsOverride.current.fit = next
  }
  const chooseKeyboard = (mode: KeyboardMode): void => {
    setKeyboardSetting(mode)
    prefsOverride.current.keyboardMode = mode
  }
  const toggleClipboard = (): void => {
    const next = !clipboardOn
    setClipboardOn(next)
    connection?.setClipboardSync(next)
  }

  const sendDropped = useCallback(
    (list: FileList): void => {
      const files: PickedFile[] = []
      for (const file of Array.from(list)) {
        const path = bridge.getPathForFile(file)
        if (path) files.push({ path, name: file.name, size: file.size })
        else toast(t('viewer.files.noPath', { name: file.name }), 'alert')
      }
      if (files.length > 0) latest.current.connection?.sendFiles(files)
    },
    [bridge, t, toast]
  )
  const pickFiles = useCallback((): void => {
    void bridge.invoke('files:pick').then(
      (files) => {
        if (files.length > 0) latest.current.connection?.sendFiles(files)
      },
      () => undefined
    )
  }, [bridge])

  const listRemoteDir = useCallback((path: string | null) => {
    const current = latest.current.connection
    return current ? current.listRemoteDir(path) : Promise.resolve({ ok: false as const, error: 'closed' as const })
  }, [])

  // a file dropped anywhere on the window must never navigate away; over the stage it is an upload
  useEffect(() => {
    const stop = (event: globalThis.DragEvent): void => {
      event.preventDefault()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'none'
    }
    window.addEventListener('dragover', stop)
    window.addEventListener('drop', stop)
    return () => {
      window.removeEventListener('dragover', stop)
      window.removeEventListener('drop', stop)
    }
  }, [])
  const filesAllowed = isLive && permissions.files
  const onStageDragOver = (event: DragEvent<HTMLElement>): void => {
    if (!event.dataTransfer.types.includes('Files')) return
    event.preventDefault()
    event.stopPropagation()
    event.dataTransfer.dropEffect = filesAllowed ? 'copy' : 'none'
    setDropping(filesAllowed)
  }
  const onStageDrop = (event: DragEvent<HTMLElement>): void => {
    event.preventDefault()
    event.stopPropagation()
    setDropping(false)
    if (!filesAllowed || event.dataTransfer.files.length === 0) return
    sendDropped(event.dataTransfer.files)
    setPanel('files')
  }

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
      (result) => {
        if (result.ok) setRetry({ busy: false, error: null })
        else setRetry({ busy: false, error: t(connectErrorKey(result.error), { name }) })
      },
      () => setRetry({ busy: false, error: t('errors.unknown') })
    )
  }

  // ---- summary of the session that just ended ----
  const summary = useRef<SessionSummaryData | null>(null)
  if (state.phase === 'ended') {
    if (summary.current === null && state.connectedAt !== null) {
      const transfers = connection?.transfers ?? []
      summary.current = { durationMs: Math.max(0, state.endedAt - state.connectedAt), sent: countDone(transfers, 'upload'), received: countDone(transfers, 'download'), route: lastRoute.current }
    }
  } else summary.current = null

  // ---- render ----
  const info: ConnectionInfo = {
    sas: 'sas' in state ? state.sas : '',
    stats: connection?.stats ?? null,
    durationMs: connectedAt !== null ? Math.max(0, now - connectedAt) : 0,
    trust: state.trust,
    mode: 'mode' in state ? state.mode : 'interactive',
    fingerprint: state.peer.fingerprint
  }
  const showPanels = isLive
  const note = !isLive
    ? null
    : state.viewOnly
      ? t('viewer.viewOnlyLocal')
      : !hostCanInject
        ? t('viewer.viewOnlyNoInput', { name })
        : !permissions.control
          ? t('viewer.viewOnly', { name })
          : null

  let card = null
  switch (screen.card) {
    case 'connecting':
      card = <ConnectingCard name={name} idText={state.peer.alias ? formatDeviceId(state.peer.id) : null} claimed={claimed} step={screen.step} onCancel={end} />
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
          onSubmit={(password, remember) => {
            want.current = 'password'
            setSubmitFailed(false)
            void bridge.invoke('viewer:submitPassword', { password, remember }).catch(() => setSubmitFailed(true))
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

  return (
    <div
      ref={rootRef}
      className="viewer"
      data-testid="viewer-root"
      data-phase={state.phase}
      data-connection={status ?? 'none'}
      data-video={isLive ? '1' : '0'}
      data-control={canControl ? '1' : '0'}
      data-card={screen.card ?? 'none'}
      data-live={isLive}
      data-toolbar={isLive ? (toolbarVisible ? 'shown' : 'hidden') : 'none'}
      data-keyboard={keyboard.mode}
      data-fullscreen={fullscreen}
    >
      <main ref={stageBoxRef} className="stage" onDragOver={onStageDragOver} onDragLeave={() => setDropping(false)} onDrop={onStageDrop}>
        <Stage
          ref={stageRef}
          stream={connection?.stream ?? null}
          showVideo={screen.showVideo}
          frozen={screen.frozen}
          live={isLive}
          canControl={canControl}
          fit={fit}
          displayId={remote?.currentDisplay ?? null}
          keyboardMode={keyboard.mode}
          platform={init.self.platform}
          label={t('viewer.remoteScreenLabel', { name })}
          send={send}
          sendReleaseAll={sendReleaseAll}
          onLocalCommand={runCommand}
          onPointerActivity={onPointerActivity}
        />
        {isLive ? (
          <Toolbar
            ref={toolbarRef}
            hidden={!toolbarVisible}
            pinned={pinned}
            peerName={name}
            claimedName={claimed}
            elapsedMs={info.durationMs}
            displays={remote?.displays ?? []}
            currentDisplay={remote?.currentDisplay ?? null}
            quality={quality}
            statsShown={statsShown}
            fit={fit}
            fullscreen={fullscreen}
            canControl={canControl}
            capabilities={capabilities}
            keyboardSetting={keyboardSetting}
            keyboard={keyboard}
            clipboardAllowed={permissions.clipboard}
            clipboardOn={clipboardOn}
            filesAllowed={permissions.files}
            panel={panel}
            unread={unread}
            popover={popover}
            info={info}
            onPopover={closePopover}
            onPin={() => setPinned((value) => !value)}
            onSelectDisplay={selectDisplay}
            onQuality={chooseQuality}
            onToggleStats={() => setStatsShown((shown) => !shown)}
            onFit={chooseFit}
            onFullscreen={toggleFullscreen}
            onCombo={sendCombo}
            onLock={() => {
              stageRef.current?.releaseAll()
              connection?.sendAction('lock')
            }}
            onKeyboardMode={chooseKeyboard}
            onClipboard={toggleClipboard}
            onPanel={togglePanel}
            onDisconnect={end}
            onHold={(reason, held) => (held ? hide.hold(reason) : hide.release(reason))}
            onShow={() => hide.poke()}
          />
        ) : null}
        {isLive && statsShown ? (
          <div className="hud" aria-hidden="true">
            <ConnectionFacts info={info} compact />
          </div>
        ) : null}
        {note ? (
          <div className="note" role="status" data-testid="viewer-view-only">
            <Icon name="eye" />
            {note}
          </div>
        ) : null}
        {dropping ? (
          <div className="stage__drop">
            <Icon name="upload" size={24} />
            {t('viewer.files.dropNow')}
          </div>
        ) : null}
        {card}
        <Toasts toasts={toasts} />
      </main>
      {showPanels && panel !== null ? (
        <div ref={panelRef} style={{ display: 'contents' }}>
          {panel === 'chat' ? (
            <ChatPanel
              name={name}
              messages={connection?.chat ?? []}
              startedAt={connectedAt}
              canSend={status === 'open'}
              onSend={(text) => {
                const sent = connection?.sendChat(text) ?? null
                if (sent) rerender()
                return sent !== null
              }}
              onClose={closePanel}
            />
          ) : (
            <FilesPanel
              name={name}
              transfers={connection?.transfers ?? []}
              downloadsDir={init.downloadsDir}
              allowed={filesAllowed && status === 'open'}
              onClose={closePanel}
              onPick={pickFiles}
              onDropFiles={sendDropped}
              onCancel={(key) => connection?.cancelTransfer(key)}
              onRetry={(key) => connection?.retryTransfer(key)}
              onShowInFolder={(id) => void bridge.invoke('files:showInFolder', { id }).catch(() => undefined)}
              listRemoteDir={listRemoteDir}
              onDownload={(path, fileName) => {
                connection?.downloadRemoteFile(path, fileName)
              }}
              {...(initialUi.filesTab ? { initialTab: initialUi.filesTab } : {})}
            />
          )}
        </div>
      ) : null}
    </div>
  )
}
