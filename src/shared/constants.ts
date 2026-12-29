/**
 * Every number of the GalmaDesk protocol and product, in one place.
 *
 * Isomorphic (no node:, no electron, no DOM). Other modules import from here instead of repeating
 * literals; `docs/PROTOCOL.md` quotes these names. Byte sizes are plain numbers, durations end in
 * `_MS` or `_SEC`.
 */

const KIB = 1024
const MIB = 1024 * KIB
const GIB = 1024 * MIB

// ───────────────────────────── versions, names ─────────────────────────────

/** Wire protocol version (`v` in `hello`, `register`, `connect-request` and the control `hello`). */
export const PROTOCOL_VERSION = 1
export const APP_NAME = 'GalmaDesk'
/** Prefix of every domain-separation label passed to `encodeFields` (see src/core/encoding.ts). */
export const LABEL_PREFIX = 'GalmaDesk/v1/'
/** The only PAKE suite of protocol v1 (same string as `SUITE_NAME` in src/core/password-auth.ts). */
export const SRP_SUITE_NAME = 'rfc5054-3072/sha256/scrypt'

// ───────────────────────────── cryptographic sizes (bytes) ─────────────────────────────

export const PUBLIC_KEY_BYTES = 32
export const SIGNATURE_BYTES = 64
export const NONCE_BYTES = 32
export const COMMIT_BYTES = 32
export const SID_BYTES = 16
export const MAC_BYTES = 32
export const SHA256_BYTES = 32
/** SRP group elements (A, B) are left-padded to the size of the 3072-bit modulus. */
export const SRP_ELEMENT_BYTES = 384
export const SRP_SALT_MIN_BYTES = 8
export const SRP_SALT_MAX_BYTES = 64
/** Bounds for scrypt parameters received from a peer (same as SCRYPT_LIMITS in src/core/password-auth.ts). */
export const SCRYPT_MIN_N = 2 ** 14
export const SCRYPT_MAX_N = 2 ** 18
export const SCRYPT_R = 8
export const SCRYPT_MIN_P = 1
export const SCRYPT_MAX_P = 4
/** Security code (SAS): 6 decimal digits, displayed "123 456". */
export const SAS_DIGITS = 6

// ───────────────────────────── identifiers and text limits ─────────────────────────────

export const DEVICE_ID_DIGITS = 9
/** Device names and aliases (UTF-16 code units). */
export const DEVICE_NAME_MAX = 64
export const ALIAS_MAX = 64
export const APP_VERSION_MAX = 32
/** `host[:port]` of a signaling server. */
export const SERVER_NAME_MAX = 255
export const URL_MAX = 2048

// ───────────────────────────── signaling (app <-> server) ─────────────────────────────

export const DEFAULT_SIGNALING_PORT = 42562
export const SIGNALING_PATH = '/ws'
export const HEALTH_PATH = '/health'
/** Maximum WebSocket frame (JSON text) in either direction. */
export const SIGNALING_MAX_FRAME_BYTES = 64 * KIB
/**
 * Clients keep their `relay` frames this much below the maximum: the server adds `from` and
 * `fromPub` before forwarding.
 */
export const SIGNALING_RELAY_HEADROOM_BYTES = 256
/** Server -> client WebSocket ping period and client -> server `ping` period. */
export const SIGNALING_PING_INTERVAL_MS = 25_000
/** Client: no frame at all from the server for this long after a `ping` => the socket is dead. */
export const SIGNALING_PONG_TIMEOUT_MS = 10_000
/** Server: time allowed between the TCP accept and a valid `register`. */
export const SIGNALING_REGISTER_TIMEOUT_MS = 10_000
/** Client: after `replaced` (close code 4001) no automatic reconnect for this long. */
export const SIGNALING_REPLACED_BACKOFF_MS = 60_000
/** Client reconnect back-off: min(MAX, BASE * 2^attempt) * random(0.5 .. 1). */
export const SIGNALING_RECONNECT_BASE_MS = 1_000
export const SIGNALING_RECONNECT_MAX_MS = 30_000
/** `server:test` / `SignalingClient.probe()` total time budget. */
export const SIGNALING_PROBE_TIMEOUT_MS = 8_000
export const PRESENCE_MAX_SUBSCRIPTIONS = 500
/** Default lifetime of TURN credentials handed out by the server. */
export const ICE_DEFAULT_TTL_SEC = 3600
/** Client: ask for fresh ICE servers when less than this remains of `iceTtlSec`. */
export const ICE_REFRESH_MARGIN_SEC = 300
export const ICE_MAX_SERVERS = 8
export const ICE_MAX_URLS_PER_SERVER = 4
export const ICE_URL_MAX = 255
export const ICE_USERNAME_MAX = 255
export const ICE_CREDENTIAL_MAX = 255

/** WebSocket close codes used by the signaling server. */
export const WS_CLOSE = {
  GOING_AWAY: 1001,
  POLICY: 1008,
  TOO_BIG: 1009,
  TRY_AGAIN: 1013,
  REPLACED: 4001,
  REGISTER_TIMEOUT: 4002
} as const

/** Server-side limits (defaults; all overridable by server configuration). */
export const SERVER_LIMITS = {
  maxConnectionsPerIp: 20,
  newIdentitiesPerIpPerHour: 10,
  /** Token bucket per connection: burst / refill per second. */
  messageBurst: 60,
  messageRefillPerSec: 20,
  /** `connect-request` relays per sender. */
  connectRequestsPerMinute: 10,
  connectRequestsPerHour: 60,
  /** A relay towards a socket with more than this buffered is refused with `busy`. */
  relayBusyBufferedBytes: 256 * KIB,
  /** A socket whose send queue exceeds this is terminated. */
  hardBufferedBytes: 2 * MIB,
  /** Invalid frames tolerated per connection before it is closed with 1008. */
  maxInvalidFrames: 10,
  /** `presence-sub` frames accepted per connection and minute (changelog A3). */
  presenceSubsPerMinute: 6,
  /** Ids never subscribed before that one identity, and one client address, may add per hour (changelog A3). */
  presenceNewIdsPerHour: 2000
} as const

// ───────────────────────────── peer handshake ─────────────────────────────

/** connect-request -> connect-ack, connect-ack -> connect-open, connect-open -> connect-auth, auth-start -> auth-challenge, auth-proof -> accept/auth-failed. */
export const HANDSHAKE_STEP_TIMEOUT_MS = 15_000
/** `connect:start` waits at most this long for a first answer (`connect-ack`, `reject`, `relay-error`) before it opens the viewer window anyway. */
export const CONNECT_PREFLIGHT_MS = 1_500
/** Allowed values of `security.requestTimeoutSec` (accept dialog). */
export const REQUEST_TIMEOUT_CHOICES_SEC = [30, 60, 120] as const
export const DEFAULT_REQUEST_TIMEOUT_SEC = 60
/** Host: how long a session without accept dialog may stay in `awaiting-decision` (password entry). */
export const PASSWORD_ONLY_TIMEOUT_SEC = 120
/** Upper bound accepted for `connect-auth.timeoutSec`. */
export const DECISION_TIMEOUT_MAX_SEC = 600
/** Viewer: extra wait on top of the host's announced decision timeout. */
export const VIEWER_DECISION_GRACE_MS = 5_000
/** accept -> ICE connected + control channel open + fingerprint verified. */
export const ICE_CONNECT_TIMEOUT_MS = 30_000
/** Passive wait while the connection is `reconnecting` before ending with `connection-lost`. */
export const RECONNECT_TIMEOUT_MS = 30_000
/** After the local user declined, requests of the same viewer key are rejected without a dialog. */
export const DECLINE_COOLDOWN_MS = 60_000
/** The Accept button is armed this long after the dialog became visible (enforced in main too). */
export const ACCEPT_ARM_DELAY_MS = 1_000
/** The accept window stays this long showing "cancelled" after the viewer gave up. */
export const ACCEPT_CANCELLED_LINGER_MS = 2_500
export const MAX_HOST_SESSIONS = 1
/**
 * Host: handshakes that nobody has authorised yet and that have no accept dialog on screen. They do
 * not occupy the session slot (CONTRACT-CHANGELOG A1); above this number new requests get `busy`.
 */
export const MAX_PENDING_HOST_HANDSHAKES = 4
/** Host: a wire `sid` seen within this time (bounded LRU of SID_REPLAY_MAX entries) is never accepted again (A9). */
export const SID_REPLAY_WINDOW_MS = 600_000
export const SID_REPLAY_MAX = 256
/** Window manager: period of the indicator re-assertion while a host session is live (A6). */
export const INDICATOR_REASSERT_MS = 2_000
export const MAX_VIEWER_SESSIONS = 8
/** Host: connect-requests tolerated per viewer key per minute / from everybody per minute; the rest is dropped silently. */
export const HOST_REQUESTS_PER_KEY_PER_MINUTE = 6
export const HOST_REQUESTS_PER_MINUTE = 30
/** An SDP must fit a relay frame together with its envelope. */
export const SDP_MAX_CHARS = 48_000
export const ICE_CANDIDATE_MAX_CHARS = 1_024
/** Trickled candidates accepted per session and direction (flood guard). */
export const ICE_MAX_CANDIDATES = 200
/** Bounded wait for `end` / `bye` to leave before windows are destroyed (quit, hang-up). */
export const END_FLUSH_MS = 500

/** Unattended password policy and SRP attempt limiter (see AttemptLimiter in src/core/password-auth.ts). */
export const UNATTENDED_PASSWORD_MIN = 10
export const PASSWORD_MAX = 256
export const ATTEMPT_LIMITS = {
  /** Consecutive failures per viewer key before delays start. */
  freeFailures: 3,
  baseDelayMs: 30_000,
  maxDelayMs: 3_600_000,
  /** Failures from all keys per window before never-authenticated keys are refused. */
  globalFailures: 10,
  globalWindowMs: 600_000
} as const

// ───────────────────────────── session channels ─────────────────────────────

export const CHANNEL_CONTROL = 'control'
export const CHANNEL_INPUT = 'input'
/** File transfer channels are labelled `f:<transferId>`. */
export const CHANNEL_FILE_PREFIX = 'f:'
/** No control frame may exceed this (SCTP maxMessageSize in Chromium 156 is 262 144). */
export const CONTROL_MAX_FRAME_BYTES = 200_000
export const INPUT_MAX_FRAME_BYTES = 4 * KIB
/** Invalid control frames tolerated per session before `bye{protocol-error}`. */
export const CONTROL_MAX_VIOLATIONS = 20
/** Viewer -> host `ping` period on the control channel. */
export const HEARTBEAT_INTERVAL_MS = 2_000
/** Host: no `ping` for this long => release every held key and button. */
export const HEARTBEAT_TIMEOUT_MS = 5_000
/** Both `hello`s must have been exchanged this long after the control channel opened. */
export const HELLO_TIMEOUT_MS = 10_000
export const CHAT_MAX_CHARS = 4_000
export const CHAT_ID_MAX = 32
/** Chat lines kept per session (older ones are dropped). */
export const CHAT_HISTORY_MAX = 500
/** Clipboard text limit, measured in UTF-8 bytes. */
export const CLIPBOARD_MAX_BYTES = 1 * MIB
/** A `clipboard` control message carries at most this many UTF-16 code units. */
export const CLIPBOARD_CHUNK_CHARS = 16_384
export const CLIPBOARD_MAX_CHUNKS = 64
export const CLIPBOARD_POLL_MS = 700
export const MAX_DISPLAYS = 16
export const DISPLAY_ID_MAX = 32
export const DISPLAY_LABEL_MAX = 64
/** Entries of a keyboard layout map exchanged in `hello` (code -> produced character). */
export const KEYBOARD_LAYOUT_MAX_KEYS = 128

// input channel
export const KEY_CODE_MAX = 32
/** `{t:'x'}` text per message (UTF-16 code units). */
export const TEXT_INPUT_MAX_CHARS = 512
export const WHEEL_MAX_DELTA = 10_000
/** CSS pixels of wheel delta that make one notch on the host. */
export const WHEEL_NOTCH_PX = 100
/** Host: wheel silence after which the next wheel message starts a new gesture (which yields at least one notch). */
export const WHEEL_GESTURE_GAP_MS = 200
/** Input messages per `host:input` IPC batch. */
export const INPUT_BATCH_MAX = 256
/** Host: a non-modifier key held this long without a repeat event is released. */
export const INPUT_MAX_HOLD_MS = 60_000
/** Modifier bit mask of `{t:'k'}.mods`. */
export const MOD = { shift: 1, ctrl: 2, alt: 4, meta: 8, altGraph: 16, capsLock: 32, numLock: 64 } as const
export const MOD_MASK = 127

// files
export const FILE_CHUNK_BYTES = 64 * KIB
/** Sender pauses above HIGH buffered bytes and resumes at LOW (`bufferedAmountLowThreshold`). */
export const FILE_BUFFER_HIGH_BYTES = 1 * MIB
export const FILE_BUFFER_LOW_BYTES = 256 * KIB
/** Receiver acknowledges at least every INTERVAL bytes persisted; sender keeps at most WINDOW unacknowledged. */
export const FILE_ACK_INTERVAL_BYTES = 1 * MIB
export const FILE_ACK_WINDOW_BYTES = 8 * MIB
/** Block size of `files:read` / `files:write` between a renderer and main. */
export const FILE_IPC_BLOCK_BYTES = 1 * MIB
export const FILE_MAX_BYTES = 50 * GIB
/** Receiver: the sender must open the `f:<id>` channel this long after `file-accept`, else the transfer is cancelled. */
export const FILE_CHANNEL_OPEN_TIMEOUT_MS = 15_000
export const FILE_NAME_MAX = 200
export const FILE_MAX_CONCURRENT = 2
/** Offers waiting for a free slot, per direction. */
export const FILE_MAX_QUEUED = 200
/** Largest transfer id (ids are positive; viewer odd, host even). */
export const FILE_ID_MAX = 0x7fffffff
export const FS_PATH_MAX = 4_096
/** Entries per `fs-list-result` message / per listing in total (then `truncated`). */
export const FS_LIST_PAGE = 100
export const FS_LIST_MAX_ENTRIES = 5_000
/** A `fs-list` / `fs-get` request without any answer after this long has failed (viewer side). */
export const FS_REQUEST_TIMEOUT_MS = 15_000
/** Sub-directory of the OS downloads folder where received files are stored. */
export const DOWNLOADS_SUBDIR = 'GalmaDesk'
export const PART_SUFFIX = '.part'

// ───────────────────────────── media ─────────────────────────────

/** `setCodecPreferences` order for codec = 'auto'. */
export const CODEC_ORDER = ['av1', 'vp9', 'vp8', 'h264'] as const
export const FPS_CHOICES = [15, 30, 60] as const
export const FIRST_FRAME_TIMEOUT_MS = 10_000
export const STATS_INTERVAL_MS = 1_000

export interface QualityProfile {
  contentHint: 'detail' | 'motion'
  /** Always applied explicitly with RTCRtpSender.setParameters. */
  maxBitrate: number
  /** Upper bound; the effective rate is min(maxFps, the viewer's fps cap). */
  maxFps: number
  degradationPreference: 'balanced' | 'maintain-resolution' | 'maintain-framerate'
  /** When set: frames wider than `aboveWidth` are scaled down by `factor`. */
  scaleDown: { aboveWidth: number; factor: number } | null
}

/** What the host applies for each preset the viewer asks for. */
export const QUALITY_PROFILES: Readonly<Record<'auto' | 'sharp' | 'smooth' | 'saver', QualityProfile>> = {
  auto: { contentHint: 'detail', maxBitrate: 8_000_000, maxFps: 30, degradationPreference: 'balanced', scaleDown: null },
  sharp: { contentHint: 'detail', maxBitrate: 20_000_000, maxFps: 30, degradationPreference: 'maintain-resolution', scaleDown: null },
  smooth: { contentHint: 'motion', maxBitrate: 12_000_000, maxFps: 60, degradationPreference: 'maintain-framerate', scaleDown: null },
  saver: { contentHint: 'detail', maxBitrate: 1_000_000, maxFps: 15, degradationPreference: 'balanced', scaleDown: { aboveWidth: 1280, factor: 2 } }
}

// ───────────────────────────── windows (content sizes, CSS px) ─────────────────────────────

export const WINDOW_SIZES = {
  main: { width: 960, height: 640, minWidth: 880, minHeight: 600 },
  accept: { width: 440, height: 540 },
  indicator: { width: 340, height: 150 },
  indicatorCollapsed: { width: 340, height: 44 },
  indicatorChat: { width: 340, height: 420 },
  viewer: { width: 1280, height: 800, minWidth: 640, minHeight: 400 }
} as const

// ───────────────────────────── local persistence ─────────────────────────────

export const CONFIG_FILE = 'config.json'
export const IDENTITY_FILE = 'identity.json'
export const PEERS_FILE = 'peers.json'
export const LOGS_DIR = 'logs'
/** Recents kept in peers.json (favourites and pinned devices are never pruned). */
export const RECENTS_MAX = 200
export const LIST_MAX_IDS = 500
