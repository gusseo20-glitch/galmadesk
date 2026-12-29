/**
 * Service interfaces of the main process and the context that ties them together.
 *
 * Main is split between three modules (see docs/ARCHITECTURE.md, module map):
 *
 *   M2 main-core      env, log, config, identity, peers, appearance, notifier, windows, localServer
 *   M4 main-platform  capability, displays, input, clipboard, files, power
 *   M3 main-session   signaling, sessions
 *
 * Every module codes against these interfaces only and is unit-tested against fakes of the others.
 * Nothing here is implemented in this file.
 *
 * Conventions
 *  - Services are plain objects created by a factory that receives the `MainContext`. A factory must
 *    not call into services of ANOTHER module while it runs (they may not exist yet): do that inside
 *    methods, event handlers, or `start()`.
 *  - `start()` is called once by the composition root (src/main/index.ts) in the order M2 -> M4 -> M3;
 *    it is where a service subscribes to the events of the others.
 *  - Events are emitted synchronously, after the service's own state has changed.
 *  - Timestamps are `Date.now()` milliseconds. Durations are measured with a monotonic clock.
 *  - Nothing may log secrets, message contents, clipboard or chat text, file names or key material.
 */
import type { KeyObject } from 'node:crypto'
import type { DesktopCapturerSource, Rectangle } from 'electron'
import type { AppConfig, ConfigPatch, ConfigResult, PublicConfig, ServerUrlSource, UnattendedCredentials } from '@shared/config'
import type { Emitter } from '@shared/emitter'
import type {
  Appearance,
  ChatMessage,
  ConnectStartResult,
  FileCloseReadResult,
  FileCloseWriteResult,
  FileOpenReadResult,
  FileOpenWriteResult,
  FileReadResult,
  FileWriteResult,
  FsListResult,
  HostCapability,
  IndicatorLayout,
  IpcEventChannel,
  IpcEventMap,
  Language,
  LocalServerStatus,
  MainRoute,
  OsPermission,
  PeerTrust,
  PickedFile,
  ServerStatus,
  ServerTestResult,
  SessionOutcome,
  SessionSummary,
  WindowRole
} from '@shared/ipc'
import type { ConnectStartArgs, FileCloseWriteArgs, FileOpenReadArgs, FileOpenWriteArgs, FileReadArgs, FileWriteArgs } from '@shared/ipc-schemas'
import type {
  ActionName,
  DeviceId,
  DisplayInfo,
  EndReason,
  IceServer,
  InputMessage,
  PeerMessage,
  Permissions,
  Platform,
  RelayErrorCode,
  RelayFromServer,
  Sid
} from '@shared/protocol'
import type { TypedIpc } from '../ipc/typed'

// ═════════════════════════════ M2 main-core ═════════════════════════════

/** Everything read from the process environment, once, at start (src/main/env.ts). */
export interface RuntimeEnv {
  readonly platform: Platform
  readonly appVersion: string
  readonly isPackaged: boolean
  /** GALMADESK_E2E=1: no native dialogs, no focus stealing (the full list is in ARCHITECTURE.md 9.3). */
  readonly e2e: boolean
  readonly userDataDir: string
  /** `<userData>/logs` */
  readonly logsDir: string
  /** `<Downloads>/GalmaDesk` (created on first use). */
  readonly downloadsDir: string
  /** OS host name, the default device name. */
  readonly hostname: string
  /** GALMADESK_SERVER_URL, or null. */
  readonly serverUrlOverride: string | null
  /** Build-time GALMADESK_DEFAULT_SERVER, or ''. */
  readonly buildDefaultServer: string
  /** GALMADESK_LANG when it is `es` or `en`. */
  readonly languageOverride: Language | null
  /** GALMADESK_INPUT_BACKEND */
  readonly inputBackend: 'auto' | 'koffi' | 'robotjs'
  /** ELECTRON_RENDERER_URL in `electron-vite dev`; always null in a packaged app. */
  readonly devServerUrl: string | null
  /** Linux: XDG_SESSION_TYPE. 'other' on Windows and macOS. */
  readonly sessionType: 'x11' | 'wayland' | 'other'
  /** Started by the OS at login (`--hidden`): do not show the main window. */
  readonly startHidden: boolean
}

export interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void
  info(message: string, meta?: Record<string, unknown>): void
  warn(message: string, meta?: Record<string, unknown>): void
  error(message: string, meta?: Record<string, unknown>): void
  /** A logger whose lines are prefixed with `scope`. */
  child(scope: string): Logger
}

export interface ConfigStore extends Emitter<{ changed: [next: AppConfig, prev: AppConfig] }> {
  get(): AppConfig
  getPublic(): PublicConfig
  /** `applyPatch` + atomic write + `changed`. Returns the validation issues instead of throwing. */
  update(patch: ConfigPatch): ConfigResult
  /**
   * Stores or removes the unattended-access verifier (`withUnattended`) and emits `changed`.
   * Build the argument with `UnattendedCredentialsSchema.parse(…)` from the record `createVerifier` returns.
   */
  setUnattended(credentials: UnattendedCredentials | null): AppConfig
  /** `effectiveServerUrl(config, env)`. */
  server(): { url: string; source: ServerUrlSource }
  /** config.json did not exist when the app started. */
  readonly firstRun: boolean
}

export interface IdentityService {
  /** 'unreadable': identity.json exists but cannot be read or decrypted. The key is NEVER regenerated then. */
  readonly error: 'unreadable' | null
  /** The accessors below throw when `error` is set. */
  readonly publicKey: Uint8Array
  /** base64url of `publicKey`, as used on the wire. */
  readonly publicKeyB64: string
  /** For `signTranscript` / `sealSdp` from src/core. Never leaves the main process. */
  readonly privateKey: KeyObject
  /** `fingerprint(publicKey)`: 5 groups of 4 characters. */
  readonly fingerprint: string
  sign(message: Uint8Array): Uint8Array
}

/** A device this one knows about, scoped to one signaling server name. */
export interface PeerRecord {
  id: DeviceId
  alias: string | null
  /** Last self-reported name (untrusted). */
  name: string | null
  platform: Platform | null
  favorite: boolean
  /** Last time this device connected TO the peer / the peer connected to this device. */
  lastOutgoingAt: number | null
  lastIncomingAt: number | null
  /** Pinned public key (base64url) and when it was pinned. */
  pin: { pub: string; since: number } | null
  /** Host side: permissions to pre-select for this viewer ("Recordar estos permisos"). Bound to the pin. */
  rememberedPermissions: Permissions | null
  /** Viewer side: an unattended password is stored (sealed) for this host. Bound to the pin. */
  hasSavedPassword: boolean
}

/**
 * peers.json. Every method takes the server name (`host[:port]`) the record belongs to.
 * Writes are atomic and debounced; `changed` fires after every mutation.
 */
export interface PeerStore extends Emitter<{ changed: [] }> {
  list(server: string): PeerRecord[]
  get(server: string, id: DeviceId): PeerRecord | null
  /** Creates the record when missing. `alias: ''` or null clears the alias. */
  update(server: string, id: DeviceId, patch: { alias?: string | null; favorite?: boolean }): PeerRecord
  /** Records a session that reached the peer: sets the timestamp, `name` and `platform`. */
  touch(server: string, id: DeviceId, direction: 'outgoing' | 'incoming', info: { name: string; platform: Platform }): void
  /** `peers:remove`: clears alias, favourite, history and saved password; keeps the pin (and the record while pinned). */
  remove(server: string, id: DeviceId): void

  /** Compares `pub` with the pin: 'new' when there is none. Never writes. */
  checkPin(server: string, id: DeviceId, pub: Uint8Array): PeerTrust
  /** Creates or REPLACES the pin. Replacing also drops the saved password and the remembered permissions. */
  setPin(server: string, id: DeviceId, pub: Uint8Array): void
  /** `peers:forgetKey`: drops the pin, the saved password and the remembered permissions. */
  forgetPin(server: string, id: DeviceId): void
  setRememberedPermissions(server: string, id: DeviceId, permissions: Permissions | null): void

  /** Sealed with the OS keyring (async safeStorage, 0600-file fallback). Needs a pin. */
  savePassword(server: string, id: DeviceId, password: string): Promise<void>
  /** null when none is stored or it cannot be decrypted (the entry is then deleted). */
  readPassword(server: string, id: DeviceId): Promise<string | null>
  deletePassword(server: string, id: DeviceId): void

  /** The id this device got from `server` the last time it registered there (shown while reconnecting). */
  getOwnId(server: string): DeviceId | null
  setOwnId(server: string, id: DeviceId): void
}

/** Resolved language and theme; follows config and the OS. Applies `nativeTheme.themeSource`. */
export interface AppearanceService extends Emitter<{ changed: [appearance: Appearance] }> {
  current(): Appearance
}

/** OS notifications. `peer` is a display label: the alias, else the grouped id. */
export type AppNotification =
  | { kind: 'minimized' }
  | { kind: 'session-started'; peer: string }
  | { kind: 'unattended-login'; peer: string }
  | { kind: 'session-ended'; peer: string; durationMs: number }
  | { kind: 'request-missed'; peer: string }
  | { kind: 'file-received'; name: string }
  | { kind: 'chat-message'; peer: string; text: string }

export interface Notifier {
  /** Best effort; silently does nothing when the OS has no notification support. */
  show(notification: AppNotification): void
}

export interface WindowInfo {
  readonly role: WindowRole
  /** The session a viewer / host / accept / indicator window belongs to; null for the main window. */
  readonly sessionId: string | null
  readonly webContentsId: number
}

/** Addresses the window of `role` (and of `sessionId` for the per-session roles). */
export interface WindowTarget {
  role: WindowRole
  sessionId?: string
}

/**
 * Creates, tracks and closes the windows of the five roles with the sizes and flags of
 * ARCHITECTURE.md 4. At most one window exists per (role, sessionId); `open*` on an existing one
 * only shows it. Events for a window are queued by the typed IPC layer until its `getInit`.
 */
export interface WindowManager
  extends Emitter<{
    /** A window is gone: closed by the user, by code, or because its renderer crashed. */
    closed: [info: WindowInfo]
    /** Keyboard focus moved into or out of a window. */
    focus: [info: WindowInfo, focused: boolean]
  }> {
  /** Shows and focuses the main window (creating it if needed) and optionally navigates it. */
  showMain(route?: MainRoute): void
  /** One viewer window per outgoing session. `title` is the peer label. */
  openViewer(sessionId: string, title: string): void
  /** The accept dialog: always-on-top `screen-saver`, never focused by default on Aceptar. */
  openAccept(sessionId: string): void
  /** The hidden host engine (`show: false`). */
  openHost(sessionId: string): void
  /** The session indicator: always-on-top, not closable while the session is active. */
  openIndicator(sessionId: string): void
  /** Closes the window of a per-session role, optionally after a delay. No-op when it does not exist. */
  close(role: Exclude<WindowRole, 'main'>, sessionId: string, delayMs?: number): void
  setIndicatorLayout(sessionId: string, layout: IndicatorLayout): void
  indicatorLayout(sessionId: string): IndicatorLayout

  /** Sends an event to one window. False when that window does not exist. */
  send<K extends IpcEventChannel>(target: WindowTarget, channel: K, ...args: IpcEventMap[K]): boolean
  /** Sends an event to every window whose role may receive it (IPC_EVENT_ROLES). */
  broadcast<K extends IpcEventChannel>(channel: K, ...args: IpcEventMap[K]): void

  infoOf(webContentsId: number): WindowInfo | null
  isFocused(target: WindowTarget): boolean
  /** Input guard: some GalmaDesk window has keyboard focus. */
  anyFocused(): boolean
  /** Input guard: screen rectangles (DIP) of every VISIBLE GalmaDesk window. */
  visibleBounds(): Rectangle[]
}

/** The embedded signaling server of LAN mode. Follows `network.localServer` in the config by itself. */
export interface LocalServerService extends Emitter<{ changed: [status: LocalServerStatus] }> {
  readonly status: LocalServerStatus
  /** Applies the current config: resolves when the server listens (or failed, or is disabled). */
  start(): Promise<void>
  stop(): Promise<void>
}

// ═════════════════════════════ M4 main-platform ═════════════════════════════

export interface HostCapabilityService extends Emitter<{ changed: [capability: HostCapability] }> {
  get(): HostCapability
  /** Re-reads the OS permissions (macOS grants happen outside the app). Called when a window gains focus. */
  refresh(): void
  /** True when remote input can be injected right now (`inputControl === 'granted'` and hosting is 'ok'). */
  controlAvailable(): boolean
  /** macOS: opens the pane of System Settings. No-op elsewhere. */
  openOsSettings(permission: OsPermission): void
}

export interface DisplayService extends Emitter<{ changed: [displays: DisplayInfo[]] }> {
  /** Stable order: primary first, then left-to-right, top-to-bottom. At most MAX_DISPLAYS. */
  list(): DisplayInfo[]
  /** Display captured for a host session; the primary one until `select` says otherwise. */
  current(sessionId: string): string
  /** False when `displayId` does not exist. On success the next capture of that session uses it. */
  select(sessionId: string, displayId: string): boolean
  /**
   * For the display-media handler: the `desktopCapturer` screen source of the session's current
   * display (`types: ['screen']`, match on `display_id`, order fallback). Never a window source.
   */
  captureSource(sessionId: string): Promise<DesktopCapturerSource | null>
}

export interface InputService {
  /** CAPABILITY tokens for the host `hello`: [] when input cannot be injected. */
  capabilities(): string[]
  /**
   * Messages of the `input` channel of a host session, already schema-checked. Dropped unless the
   * session is connected and has the `control` permission; pointer events inside a visible GalmaDesk
   * window and key / text events while a GalmaDesk window is focused are dropped too.
   */
  handle(sessionId: string, messages: readonly InputMessage[]): void
  /** `action{name}` from the viewer: same checks as `handle`. */
  action(sessionId: string, name: ActionName): void
  /** Releases every key and button this session holds. Idempotent. */
  releaseAll(sessionId: string): void
  /** App exit: release everything and unload the backend. */
  dispose(): void
}

export interface ClipboardService {
  /** Electron's main-process clipboard (asynchronous in Electron 45). Plain text only. */
  readText(): Promise<string>
  writeText(text: string): Promise<void>
  /**
   * Text that arrived from the peer of `sessionId`: written to the clipboard when the session is
   * connected and has the `clipboard` permission and the text is at most CLIPBOARD_MAX_BYTES.
   * Polling, echo suppression and the outgoing `session:command{clipboard}` are internal.
   */
  applyRemote(sessionId: string, text: string): void
}

/**
 * File I/O for transfers. Handles are keyed by (sessionId, transfer id). Host sessions need the
 * `files` permission for everything; all handles of a session are dropped (and `.part` files
 * deleted) when it ends or loses the permission. No method throws for an expected failure.
 */
export interface FileService {
  /** Native "open" dialog attached to the viewer window. Under GALMADESK_E2E see ARCHITECTURE.md 9.3. */
  pick(sessionId: string): Promise<PickedFile[]>
  /** Host side of `fs-list`: real paths, unreadable entries skipped, at most FS_LIST_MAX_ENTRIES. */
  list(sessionId: string, path: string | null): Promise<FsListResult>
  openRead(sessionId: string, args: FileOpenReadArgs): Promise<FileOpenReadResult>
  read(sessionId: string, args: FileReadArgs): Promise<FileReadResult>
  closeRead(sessionId: string, id: number): Promise<FileCloseReadResult>
  openWrite(sessionId: string, args: FileOpenWriteArgs): Promise<FileOpenWriteResult>
  write(sessionId: string, args: FileWriteArgs): Promise<FileWriteResult>
  closeWrite(sessionId: string, args: FileCloseWriteArgs): Promise<FileCloseWriteResult>
  /** Drops a read or write handle; deletes the `.part` file of a write. */
  abort(sessionId: string, id: number): void
  /** A completed download of this session. */
  showInFolder(sessionId: string, id: number): void
}

export interface PowerService {
  /** True while display sleep is blocked (some session is connected). Managed internally. */
  readonly blocking: boolean
}

// ═════════════════════════════ M3 main-session ═════════════════════════════

export interface SignalingClient
  extends Emitter<{
    status: [status: ServerStatus]
    /** Registration succeeded (also after every reconnect). */
    registered: [info: { id: DeviceId; serverName: string }]
    /** A relayed peer message. `msg` is NOT validated yet; `fromPub` is what the server claims. */
    relay: [message: RelayFromServer]
    relayError: [error: { sid: Sid; code: RelayErrorCode }]
    /** null = unknown again (the connection to the server was lost). */
    presence: [id: DeviceId, online: boolean | null]
  }> {
  /** Connects to `config.server()` and keeps the connection up (backoff with jitter, `replaced` rule). Follows config changes. */
  start(): void
  stop(): Promise<void>
  readonly status: ServerStatus
  /** Id on the current server while online, else the last one known for it (PeerStore.getOwnId). */
  readonly deviceId: DeviceId | null
  /** Name signed at registration; null when unconfigured. */
  readonly serverName: string | null
  /** False when not online or when the encoded frame would exceed SIGNALING_MAX_FRAME_BYTES - SIGNALING_RELAY_HEADROOM_BYTES. */
  relay(to: DeviceId, sid: Sid, msg: PeerMessage): boolean
  /** Servers from the signaling server with credentials valid for at least ICE_REFRESH_MARGIN_SEC. [] when offline. */
  iceServers(): Promise<IceServer[]>
  presenceOf(id: DeviceId): boolean | null
  /** `server:reconnect` */
  reconnectNow(): void
  /** `server:test` */
  probe(url: string): Promise<ServerTestResult>
}

export interface SessionManager
  extends Emitter<{
    /** The list of live sessions changed in any way (also phase and permissions). */
    changed: [sessions: SessionSummary[]]
    /** A session reached `connected` for the first time (certificate verified). */
    connected: [session: SessionSummary]
    /** Permissions of a connected session changed. */
    permissions: [session: SessionSummary]
    /** A session is over. Emitted FIRST in the teardown, with the last snapshot (see ARCHITECTURE.md 6.4). */
    ended: [session: SessionSummary, outcome: SessionOutcome]
    incomingPaused: [paused: boolean]
  }> {
  /** Subscribes to the signaling client and the window manager. */
  start(): void
  list(): SessionSummary[]
  get(sessionId: string): SessionSummary | null
  readonly incomingPaused: boolean
  setIncomingPaused(paused: boolean): void
  /** `connect:start` */
  connect(args: ConnectStartArgs): Promise<ConnectStartResult>
  /** Ends a live session; default reason `hangup` (`cancelled` before it connected). */
  end(sessionId: string, reason?: EndReason): void
  /** App quit: ends everything and resolves once the `end` messages had END_FLUSH_MS to leave. */
  endAll(reason: EndReason): Promise<void>
  /** Host sessions only; `control` is forced off when input cannot be injected. False when refused. */
  setPermissions(sessionId: string, permissions: Permissions): boolean
  /** Display-media handler: true for a host session that is authorised (negotiating, connected or reconnecting). */
  mayCapture(sessionId: string): boolean
  /** Host side conversation (for `indicator:getInit`). */
  chat(sessionId: string): ChatMessage[]
}

// ═════════════════════════════ the context ═════════════════════════════

export interface MainContext {
  // M2 main-core
  readonly env: RuntimeEnv
  readonly log: Logger
  readonly config: ConfigStore
  readonly identity: IdentityService
  readonly peers: PeerStore
  readonly appearance: AppearanceService
  readonly notifier: Notifier
  readonly ipc: TypedIpc
  readonly windows: WindowManager
  readonly localServer: LocalServerService
  // M4 main-platform
  readonly capability: HostCapabilityService
  readonly displays: DisplayService
  readonly input: InputService
  readonly clipboard: ClipboardService
  readonly files: FileService
  readonly power: PowerService
  // M3 main-session
  readonly signaling: SignalingClient
  readonly sessions: SessionManager
}

export type CoreServices = Pick<MainContext, 'env' | 'log' | 'config' | 'identity' | 'peers' | 'appearance' | 'notifier' | 'ipc' | 'windows' | 'localServer'>
export type PlatformServices = Pick<MainContext, 'capability' | 'displays' | 'input' | 'clipboard' | 'files' | 'power'>
export type SessionServices = Pick<MainContext, 'signaling' | 'sessions'>

/** What a module factory returns: its services, and the hook that wires them to the others. */
export interface ModuleHandle<S> {
  readonly services: S
  /** Called once, after EVERY module was created and all IPC handlers are registered. */
  start(): void
}

/**
 * Entry points of the three modules (exact files and export names). The composition root
 * (src/main/index.ts) calls them in this order and copies each `services` into one context object:
 *
 *   src/main/services/core-services.ts      createCoreServices(): Promise<ModuleHandle<CoreServices>>
 *   src/main/services/platform-services.ts  createPlatformServices(ctx): ModuleHandle<PlatformServices>
 *   src/main/services/session-services.ts   createSessionServices(ctx): ModuleHandle<SessionServices>
 *   src/main/ipc/core.ts                    registerCoreIpc(ctx): void
 *   src/main/ipc/platform.ts                registerPlatformIpc(ctx): void
 *   src/main/ipc/session.ts                 registerSessionIpc(ctx): void
 *
 * then `core.start()`, `platform.start()`, `session.start()`.
 */
export type CreateCoreServices = () => Promise<ModuleHandle<CoreServices>>
export type CreatePlatformServices = (ctx: MainContext) => ModuleHandle<PlatformServices>
export type CreateSessionServices = (ctx: MainContext) => ModuleHandle<SessionServices>
export type RegisterIpc = (ctx: MainContext) => void
