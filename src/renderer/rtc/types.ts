/**
 * The seam between the WebRTC layer (M5: `src/renderer/rtc/**`, `src/renderer/host/**`) and the
 * viewer UI (M7: `src/renderer/session/**`).
 *
 * M5 owns the RTCPeerConnection, the data channels and everything that travels on them, for both
 * roles. The viewer UI never touches WebRTC or the `rtc:*` / `session:*` / `files:*` IPC channels:
 * it drives one `ViewerConnection` per attempt and renders what it exposes. The host engine has no
 * consumer inside the renderer (its seams are the IPC contract and the wire protocol).
 *
 * Exact entry points M5 must provide in `src/renderer/rtc/index.ts`:
 *
 *   createViewerConnection(options: ViewerConnectionOptions): ViewerConnection
 *   startHostEngine(bridge: RtcBridge): void                    // called by src/renderer/host/main.tsx
 *   readKeyboardLayout(): Promise<KeyboardLayout | null>        // navigator.keyboard.getLayoutMap(), bounded
 *
 * Who talks to main
 *  - M7 owns `viewer:getInit`, `viewer:state`, `viewer:submitPassword`, `viewer:end`, `viewer:retry`,
 *    `files:pick`, `files:showInFolder`.
 *  - M5 owns every other channel a viewer or host window may use.
 *  - Ending a session always goes through main: the UI calls `viewer:end`, main answers with
 *    `session:command{end}`, the connection sends `bye` and closes. `close()` is only for
 *    discarding a connection (before `viewer:retry`, or when the window goes away).
 */
import type { Emitter } from '@shared/emitter'
import type { ChatMessage, FsListResult, GalmaBridge, PickedFile, ViewerPrefs } from '@shared/ipc'
import type {
  ActionName,
  DisplayInfo,
  EffectiveKeyboardMode,
  EndReason,
  FileErrorCode,
  FileRejectReason,
  Fps,
  InputMessage,
  KeyboardLayout,
  Permissions,
  Platform,
  QualityPreset
} from '@shared/protocol'

/** The part of `window.galma` the WebRTC layer uses; injected so that it can be faked in tests. */
export type RtcBridge = Pick<GalmaBridge, 'invoke' | 'send' | 'on'>

export interface ViewerConnectionOptions {
  bridge: RtcBridge
  /** From `ViewerState`; events of other sessions are ignored. */
  sessionId: string
  /** `ViewerInit.prefs`: initial quality preset, fps cap and codec preference. */
  prefs: ViewerPrefs
  /** `ViewerInit.self.platform`, for the `hello` message. */
  platform: Platform
  /** "Conectar solo para ver": `sendInput` never sends anything. */
  viewOnly: boolean
}

/**
 *  idle          created; `start()` not called
 *  negotiating   `rtc:begin` done or in flight; waiting for the offer, ICE and DTLS
 *  verifying     DTLS is up: `rtc:verify` in flight, then waiting for the host's `hello`
 *  open          certificate verified and `hello`s exchanged: video may be shown, input is sent
 *  reconnecting  ICE lost after `open`; nothing is sent; the last frame may stay on screen
 *  closed        terminal
 */
export type ViewerConnectionStatus = 'idle' | 'negotiating' | 'verifying' | 'open' | 'reconnecting' | 'closed'

export interface ViewerConnectionState {
  status: ViewerConnectionStatus
  /** A decoded video frame has arrived since the connection opened (or since the last display switch). */
  hasVideo: boolean
  /** Why it closed; null while not closed. `by: 'remote'` = the host said `bye`. */
  closed: { reason: EndReason; by: 'local' | 'remote' } | null
}

/** What the host said in its `hello`, kept current with later `displays` messages. */
export interface RemoteHost {
  platform: Platform
  displays: DisplayInfo[]
  currentDisplay: string
  keyboardLayout: KeyboardLayout | null
  /** CAPABILITY tokens. Without `input` the host cannot be controlled (view only). */
  capabilities: string[]
}

/** For the connection-info panel; sampled every STATS_INTERVAL_MS while open. */
export interface ConnectionStats {
  /** Selected candidate pair: `relay` when either side uses a TURN candidate. */
  route: 'direct' | 'relay' | null
  rttMs: number | null
  /** Received video. */
  width: number | null
  height: number | null
  fps: number | null
  bitrateKbps: number | null
  /** 'AV1' | 'VP9' | 'VP8' | 'H264' */
  codec: string | null
}

/**
 *  queued     waiting for a free slot (FILE_MAX_CONCURRENT) or, for a download, for the host's offer
 *  offered    `file-offer` sent, waiting for the answer
 *  active     bytes are flowing
 *  verifying  all bytes sent / received, waiting for the hash check
 *  done | failed | cancelled   terminal (`rejected` offers end as `failed` with a FileRejectReason)
 */
export type TransferStatus = 'queued' | 'offered' | 'active' | 'verifying' | 'done' | 'failed' | 'cancelled'

export type TransferError =
  | FileRejectReason
  | FileErrorCode
  /** The connection or the file channel went away. */
  | 'interrupted'
  /** A download request answered with `fs-error` (the code is one of FsErrorCode) or not at all. */
  | 'not-found'
  | 'access-denied'
  | 'timeout'

export interface TransferView {
  /** Stable local key (the wire id of a download is only known when the host offers it). */
  key: string
  direction: 'upload' | 'download'
  name: string
  /** 0 until known (downloads before the offer). */
  size: number
  transferred: number
  status: TransferStatus
  error: TransferError | null
  /** Download done: final file name inside `ViewerInit.downloadsDir`. */
  savedName: string | null
  /** Wire id of a completed download, for `files:showInFolder`; null otherwise. */
  showInFolderId: number | null
}

export type RemoteDirResult = FsListResult | { ok: false; error: 'timeout' | 'closed' }

export interface ViewerConnectionEvents {
  state: [state: ViewerConnectionState]
  /** The remote video stream exists: attach it to the `<video>` element at once (decoding needs a sink). */
  stream: [stream: MediaStream]
  /** The host's `hello` arrived, or its display list / current display changed. */
  remote: [remote: RemoteHost]
  permissions: [permissions: Permissions, previous: Permissions]
  chat: [message: ChatMessage]
  /** The whole list, on every change (progress is coalesced to at most 4 updates per second). */
  transfers: [transfers: TransferView[]]
  stats: [stats: ConnectionStats]
}

export interface ViewerConnection extends Emitter<ViewerConnectionEvents> {
  readonly state: ViewerConnectionState
  readonly stream: MediaStream | null
  /** null until the host's `hello`. */
  readonly remote: RemoteHost | null
  /** As announced by the host; everything false until then. */
  readonly permissions: Permissions
  /** `navigator.keyboard.getLayoutMap()` of this device as sent in `hello`; null when unavailable. */
  readonly localKeyboardLayout: KeyboardLayout | null
  readonly chat: readonly ChatMessage[]
  readonly transfers: readonly TransferView[]
  readonly stats: ConnectionStats | null

  /**
   * Subscribes to the bridge and calls `rtc:begin`. Call it once, synchronously in the handler
   * that sees `ViewerState.phase` become `negotiating`.
   */
  start(): void

  /**
   * Sends one message on the `input` channel. Silently dropped unless the connection is `open`,
   * the host granted `control`, the host has the `input` capability and `viewOnly` is false.
   */
  sendInput(message: InputMessage): void
  /** Sends `{t:'r'}` (blur, visibility change, fullscreen exit). Subject to the same conditions. */
  releaseAll(): void
  selectDisplay(id: string): void
  setQuality(preset: QualityPreset, fps: Fps): void
  /** Tells the host which mode is in effect (informational). */
  setKeyboardMode(mode: EffectiveKeyboardMode): void
  /** Only actions listed in `remote.capabilities` are sent. */
  sendAction(name: ActionName): void
  /** Pauses / resumes clipboard sync on this side (toolbar toggle). On by default. */
  setClipboardSync(enabled: boolean): void
  /** null when the text is empty, too long, or the connection is not open. */
  sendChat(text: string): ChatMessage | null

  /** Queues uploads (needs the `files` permission; otherwise they fail with `not-permitted`). */
  sendFiles(files: readonly PickedFile[]): void
  /** `fs-list`. `path: null` = the host user's home directory. Pages are merged. */
  listRemoteDir(path: string | null): Promise<RemoteDirResult>
  /** `fs-get`: the transfer appears in `transfers` at once (status `queued`). */
  downloadRemoteFile(path: string, name: string): void
  cancelTransfer(key: string): void
  /** Re-queues a failed or cancelled transfer under the same key. */
  retryTransfer(key: string): void

  /** Discards the connection: `bye{reason}` if the control channel is open, then closes everything. Idempotent. */
  close(reason?: EndReason): void
}
