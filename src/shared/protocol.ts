/**
 * GalmaDesk wire protocol v1: zod schemas + inferred types for everything that crosses the network.
 *
 *   1. signaling        app <-> server, JSON text frames over WebSocket      ClientToServer / ServerToClient
 *   2. peer handshake   viewer <-> host, relayed by the server inside `relay` PeerMessage
 *   3. control channel  WebRTC data channel `control`, JSON, both ways        HostControlMessage / ViewerControlMessage
 *   4. input channel    WebRTC data channel `input`, JSON, viewer -> host     InputMessage
 *   5. file channels    WebRTC data channels `f:<id>`, binary + `ack` frames  FileAckFrame
 *
 * Rules: every object is strict (unknown keys are an error), every string and array is bounded,
 * binary values are base64url without padding in canonical form. `docs/PROTOCOL.md` is the prose
 * description of this file; when they disagree, this file is right and the document gets fixed.
 *
 * Isomorphic: no node:, no electron, no DOM at import time.
 */
import { z } from 'zod'
import * as C from './constants'

// ───────────────────────────── primitives ─────────────────────────────

const B64U_CHARS = /^[A-Za-z0-9_-]*$/
/** Last character of a canonical encoding whose length is 2 (mod 4): four zero padding bits. */
const B64U_TAIL_2 = 'AQgw'
/** Last character of a canonical encoding whose length is 3 (mod 4): two zero padding bits. */
const B64U_TAIL_3 = 'AEIMQUYcgkosw048'

/** True for base64url without padding that has exactly one valid encoding (what `fromB64u` in src/core accepts). */
export function isCanonicalB64u(text: string): boolean {
  if (!B64U_CHARS.test(text)) return false
  const rem = text.length % 4
  if (rem === 1) return false
  if (rem === 0) return true
  const last = text.charAt(text.length - 1)
  return (rem === 2 ? B64U_TAIL_2 : B64U_TAIL_3).includes(last)
}

/** Number of characters of the base64url encoding (no padding) of `bytes` bytes. */
export function b64uLength(bytes: number): number {
  return Math.ceil((bytes * 4) / 3)
}

/** Canonical base64url string that decodes to between `minBytes` and `maxBytes` bytes. */
export function b64uSchema(minBytes: number, maxBytes: number = minBytes): z.ZodString {
  return z
    .string()
    .min(b64uLength(minBytes))
    .max(b64uLength(maxBytes))
    .refine(isCanonicalB64u, { message: 'not canonical base64url' })
}

/** No C0 control characters or DEL: single-line text that is safe to log and to lay out. */
const NO_CONTROL = /^[^\u0000-\u001f\u007f]*$/
const singleLine = (max: number): z.ZodString => z.string().max(max).regex(NO_CONTROL)
/**
 * Names shown to the other user (device names, file names, directory entries): no control characters
 * (C0, DEL, C1), no format characters (bidi overrides, zero-width, BOM…), no line / paragraph separator.
 */
const NO_INVISIBLE = /^[^\p{Cc}\p{Cf}\u2028\u2029]*$/u

export const PublicKeySchema = b64uSchema(C.PUBLIC_KEY_BYTES)
export const SignatureSchema = b64uSchema(C.SIGNATURE_BYTES)
export const NonceSchema = b64uSchema(C.NONCE_BYTES)
export const MacSchema = b64uSchema(C.MAC_BYTES)
export const Sha256Schema = b64uSchema(C.SHA256_BYTES)
/** Session id: 16 random bytes chosen by the viewer (22 characters). */
export const SidSchema = b64uSchema(C.SID_BYTES)
export type Sid = z.infer<typeof SidSchema>

// ───────────────────────────── device ids ─────────────────────────────

const DEVICE_ID_RE = /^[1-9][0-9]{8}$/
export const DeviceIdSchema = z.string().regex(DEVICE_ID_RE)
/** Nine decimal digits, the first one non-zero. A locator assigned by a signaling server, never an identity. */
export type DeviceId = z.infer<typeof DeviceIdSchema>

export function isDeviceId(value: unknown): value is DeviceId {
  return typeof value === 'string' && DEVICE_ID_RE.test(value)
}

/** Accepts "123 456 789", "123-456-789", "123.456.789", "123456789" (and surrounding space). Null when not an id. */
export function parseDeviceId(text: string): DeviceId | null {
  const digits = text.replace(/[\s.\-\u00a0]/g, '')
  return isDeviceId(digits) ? digits : null
}

/** "123456789" -> "123 456 789". Anything that is not an id is returned unchanged. */
export function formatDeviceId(id: string): string {
  return isDeviceId(id) ? `${id.slice(0, 3)} ${id.slice(3, 6)} ${id.slice(6)}` : id
}

/**
 * Formatting while typing: keeps at most nine digits of `text` and groups them 3-3-3
 * ("1234" -> "123 4"). Used by the id field; the result is not necessarily a complete id.
 */
export function groupDeviceIdInput(text: string): string {
  const digits = text.replace(/\D/g, '').slice(0, C.DEVICE_ID_DIGITS)
  return digits.replace(/(\d{3})(?=\d)/g, '$1 ')
}

/** Security code as shown to users: "123 456" (the exact output of `shortAuthString` in src/core/handshake.ts). */
export const SasSchema = z.string().regex(/^[0-9]{3} [0-9]{3}$/)

// ───────────────────────────── enums ─────────────────────────────

export const PlatformSchema = z.enum(['win32', 'darwin', 'linux'])
export type Platform = z.infer<typeof PlatformSchema>

/** How a session gets authorised. */
export const AuthModeSchema = z.enum(['interactive', 'password'])
export type AuthMode = z.infer<typeof AuthModeSchema>

/** What the host offers right now; this exact string is part of the handshake transcript. */
export const AuthModesSchema = z.enum(['interactive', 'password', 'interactive,password'])
export type AuthModes = z.infer<typeof AuthModesSchema>

export function formatAuthModes(offer: { interactive: boolean; password: boolean }): AuthModes | null {
  if (offer.interactive && offer.password) return 'interactive,password'
  if (offer.interactive) return 'interactive'
  return offer.password ? 'password' : null
}

export function parseAuthModes(modes: AuthModes): { interactive: boolean; password: boolean } {
  return { interactive: modes !== 'password', password: modes !== 'interactive' }
}

/** Viewing the screen is implied by an authorised session; these are the three revocable permissions. */
export const PermissionsSchema = z.strictObject({
  control: z.boolean(),
  clipboard: z.boolean(),
  files: z.boolean()
})
export type Permissions = z.infer<typeof PermissionsSchema>
export const PERMISSION_NAMES = ['control', 'clipboard', 'files'] as const
export type PermissionName = (typeof PERMISSION_NAMES)[number]

export const QualityPresetSchema = z.enum(['auto', 'sharp', 'smooth', 'saver'])
export type QualityPreset = z.infer<typeof QualityPresetSchema>

export const CodecSchema = z.enum(['auto', 'av1', 'vp9', 'vp8', 'h264'])
export type Codec = z.infer<typeof CodecSchema>

export const FpsSchema = z.union([z.literal(15), z.literal(30), z.literal(60)])
export type Fps = z.infer<typeof FpsSchema>

export const FitModeSchema = z.enum(['window', 'original', 'fill'])
export type FitMode = z.infer<typeof FitModeSchema>

/** User setting. `auto` resolves to `physical` when both keyboard layouts are identical, else `text`. */
export const KeyboardModeSchema = z.enum(['auto', 'physical', 'text'])
export type KeyboardMode = z.infer<typeof KeyboardModeSchema>
/** What actually runs on a session (never `auto`). */
export const EffectiveKeyboardModeSchema = z.enum(['physical', 'text'])
export type EffectiveKeyboardMode = z.infer<typeof EffectiveKeyboardModeSchema>

/** `MouseEvent.button` numbering. */
export const MOUSE_BUTTON = { left: 0, middle: 1, right: 2, back: 3, forward: 4 } as const
export const MouseButtonSchema = z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(4)])
export type MouseButton = z.infer<typeof MouseButtonSchema>

/** Host-side actions that cannot be expressed as plain key events. */
export const ActionNameSchema = z.enum(['ctrl-alt-del', 'lock'])
export type ActionName = z.infer<typeof ActionNameSchema>

/** Capability tokens of the control `hello`. Unknown tokens are ignored. */
export const CAPABILITY = {
  /** Host: input injection works on this machine right now. */
  input: 'input',
  /** Host: `action{name:'ctrl-alt-del'}` is supported. */
  actionCtrlAltDel: 'action:ctrl-alt-del',
  /** Host: `action{name:'lock'}` is supported. */
  actionLock: 'action:lock'
} as const

/** Reasons of the handshake `reject` message (host -> viewer). */
export const RejectReasonSchema = z.enum([
  'blocked', // the viewer id is on the host's block list
  'not-allowed', // an allow list exists and the viewer id is not on it
  'incoming-disabled', // the host offers no auth mode (paused, both modes off, or it cannot host)
  'busy', // the host already has a pending request or a session
  'version', // unsupported protocol version
  'declined-recently', // declined less than DECLINE_COOLDOWN_MS ago; no dialog was shown
  'declined', // the host user pressed Reject
  'timeout' // nobody answered the dialog (or no password arrived) in time
])
export type RejectReason = z.infer<typeof RejectReasonSchema>

/** Reasons of the handshake `end` message and of the control `bye` message (either direction). */
export const EndReasonSchema = z.enum([
  'hangup', // the sender's user ended the session
  'cancelled', // the viewer gave up before the session was authorised
  'quit', // the sender's application is exiting
  'timeout', // a handshake step timed out
  'protocol-error', // malformed or unexpected message
  'security-error', // a signature, commitment, MAC or fingerprint check failed
  'ice-failed', // no connectivity within ICE_CONNECT_TIMEOUT_MS
  'connection-lost', // connectivity lost and not recovered within RECONNECT_TIMEOUT_MS
  'capture-failed', // the host could not capture its screen
  'internal-error'
])
export type EndReason = z.infer<typeof EndReasonSchema>

export const RelayErrorCodeSchema = z.enum(['offline', 'rate-limited', 'too-large', 'invalid', 'busy'])
export type RelayErrorCode = z.infer<typeof RelayErrorCodeSchema>

export const SignalingErrorCodeSchema = z.enum([
  'bad-message', // not JSON, unknown type, invalid fields, or a message that needs registration first
  'bad-signature', // registration signature does not verify (followed by close 1008)
  'bad-server-name', // `serverName` is not a name of this server (followed by close 1008)
  'version', // unsupported protocol version (followed by close 1008)
  'rate-limited', // message dropped; `retryAfterMs` says when to try again
  'internal'
])
export type SignalingErrorCode = z.infer<typeof SignalingErrorCodeSchema>

// ───────────────────────────── ICE ─────────────────────────────

export const IceServerSchema = z.strictObject({
  urls: z
    .array(z.string().max(C.ICE_URL_MAX).regex(/^(stun|stuns|turn|turns):[^\s]+$/))
    .min(1)
    .max(C.ICE_MAX_URLS_PER_SERVER),
  username: z.string().max(C.ICE_USERNAME_MAX).exactOptional(),
  credential: z.string().max(C.ICE_CREDENTIAL_MAX).exactOptional()
})
/** Structurally an `RTCIceServer`. */
export type IceServer = z.infer<typeof IceServerSchema>
export const IceServersSchema = z.array(IceServerSchema).max(C.ICE_MAX_SERVERS)

/** `RTCIceCandidate.toJSON()`. */
export const IceCandidateSchema = z.strictObject({
  candidate: z.string().max(C.ICE_CANDIDATE_MAX_CHARS).regex(NO_CONTROL),
  sdpMid: z.string().max(16).nullable(),
  sdpMLineIndex: z.int().min(0).max(15).nullable(),
  usernameFragment: z.string().max(256).nullable()
})
export type IceCandidate = z.infer<typeof IceCandidateSchema>

// ───────────────────────────── 1. signaling ─────────────────────────────

const VersionSchema = z.int().min(1).max(65535)
const AppVersionSchema = z.string().regex(/^[0-9A-Za-z.+-]{1,32}$/)
/** `host[:port]` the client dialled, lower case (see `serverNameFromUrl`). */
export const ServerNameSchema = z.string().min(1).max(C.SERVER_NAME_MAX).regex(/^[a-z0-9.\-[\]:]+$/)

/** The server relays `msg` without interpreting it; it only reads `t` (rate limit of `connect-request`). */
export const RelayPayloadSchema = z.looseObject({ t: z.string().min(1).max(32) })
export type RelayPayload = z.infer<typeof RelayPayloadSchema>

export const ClientToServerSchema = z.discriminatedUnion('t', [
  z.strictObject({
    t: z.literal('register'),
    v: VersionSchema,
    pub: PublicKeySchema,
    serverName: ServerNameSchema,
    /** Ed25519(encodeFields('GalmaDesk/v1/register', [serverName, serverNonce, pub])) */
    sig: SignatureSchema,
    appVersion: AppVersionSchema,
    platform: PlatformSchema
  }),
  z.strictObject({ t: z.literal('ping') }),
  /** Replaces the whole subscription set. */
  z.strictObject({ t: z.literal('presence-sub'), ids: z.array(DeviceIdSchema).max(C.PRESENCE_MAX_SUBSCRIPTIONS) }),
  z.strictObject({ t: z.literal('ice-refresh') }),
  z.strictObject({ t: z.literal('relay'), to: DeviceIdSchema, sid: SidSchema, msg: RelayPayloadSchema })
])
export type ClientToServer = z.infer<typeof ClientToServerSchema>

export const ServerToClientSchema = z.discriminatedUnion('t', [
  z.strictObject({
    t: z.literal('hello'),
    v: VersionSchema,
    serverNonce: NonceSchema,
    serverVersion: AppVersionSchema
  }),
  z.strictObject({
    t: z.literal('registered'),
    id: DeviceIdSchema,
    iceServers: IceServersSchema,
    iceTtlSec: z.int().min(0).max(7 * 86_400)
  }),
  /** Another connection registered with the same key; the socket is then closed with 4001. */
  z.strictObject({ t: z.literal('replaced') }),
  z.strictObject({ t: z.literal('pong') }),
  z.strictObject({ t: z.literal('presence'), id: DeviceIdSchema, online: z.boolean() }),
  z.strictObject({ t: z.literal('ice'), iceServers: IceServersSchema, iceTtlSec: z.int().min(0).max(7 * 86_400) }),
  z.strictObject({
    t: z.literal('relay'),
    from: DeviceIdSchema,
    /** The key the server has registered for `from`. Server-asserted, like `from`: untrusted. */
    fromPub: PublicKeySchema,
    sid: SidSchema,
    msg: RelayPayloadSchema
  }),
  z.strictObject({ t: z.literal('relay-error'), sid: SidSchema, code: RelayErrorCodeSchema }),
  z.strictObject({
    t: z.literal('error'),
    code: SignalingErrorCodeSchema,
    retryAfterMs: z.int().min(0).max(86_400_000).exactOptional()
  })
])
export type ServerToClient = z.infer<typeof ServerToClientSchema>
export type RelayFromServer = Extract<ServerToClient, { t: 'relay' }>

/**
 * The name a client signs when registering: `host[:port]` of the URL it dials, lower case, default
 * ports removed (what `URL.host` gives). Null when the URL is not a ws:// or wss:// URL.
 */
export function serverNameFromUrl(url: string): string | null {
  const parsed = parseServerUrl(url)
  return parsed ? parsed.host.toLowerCase() : null
}

function parseServerUrl(url: string): URL | null {
  if (typeof url !== 'string' || url.length > C.URL_MAX) return null
  let parsed: URL
  try {
    parsed = new URL(url.trim())
  } catch {
    return null
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return null
  if (parsed.host === '' || parsed.username !== '' || parsed.password !== '') return null
  return parsed
}

/**
 * Canonical form of a signaling server URL typed by a user, or null when it is not acceptable.
 * "wss://signal.example.org" -> "wss://signal.example.org/ws"; an explicit path is kept
 * (reverse proxies that publish the server under a sub-path); query and fragment are dropped.
 */
export function normalizeServerUrl(input: string): string | null {
  const parsed = parseServerUrl(input)
  if (!parsed) return null
  const path = parsed.pathname === '/' || parsed.pathname === '' ? C.SIGNALING_PATH : parsed.pathname
  return `${parsed.protocol}//${parsed.host.toLowerCase()}${path}`
}

// ───────────────────────────── 2. peer handshake ─────────────────────────────

const DeviceNameSchema = z.string().max(C.DEVICE_NAME_MAX).regex(NO_INVISIBLE)

export const ScryptParamsSchema = z.strictObject({
  N: z
    .int()
    .min(C.SCRYPT_MIN_N)
    .max(C.SCRYPT_MAX_N)
    .refine((n) => (n & (n - 1)) === 0, { message: 'N must be a power of two' }),
  r: z.literal(C.SCRYPT_R),
  p: z.int().min(C.SCRYPT_MIN_P).max(C.SCRYPT_MAX_P)
})
export type ScryptParams = z.infer<typeof ScryptParamsSchema>

const SrpElementSchema = b64uSchema(C.SRP_ELEMENT_BYTES)

export const ConnectRequestSchema = z.strictObject({
  t: z.literal('connect-request'),
  v: VersionSchema,
  viewerId: DeviceIdSchema,
  hostId: DeviceIdSchema,
  viewerPub: PublicKeySchema,
  /** SHA-256(encodeFields('GalmaDesk/v1/nonce-commit', [nonceV])) */
  commitV: b64uSchema(C.COMMIT_BYTES),
  /** The authorisation the viewer intends to use; the host shows its dialog only for `interactive`. */
  want: AuthModeSchema,
  /** Self-reported, unauthenticated: display in quotes, never as an identity. */
  viewerName: DeviceNameSchema,
  platform: PlatformSchema,
  appVersion: AppVersionSchema
})

export const ConnectAckSchema = z.strictObject({
  t: z.literal('connect-ack'),
  hostPub: PublicKeySchema,
  nonceH: NonceSchema,
  authModes: AuthModesSchema,
  hostName: DeviceNameSchema,
  platform: PlatformSchema,
  appVersion: AppVersionSchema
})

export const ConnectOpenSchema = z.strictObject({
  t: z.literal('connect-open'),
  nonceV: NonceSchema,
  /** Sign_V(encodeFields('GalmaDesk/v1/transcript-signature', ['viewer', TH])) */
  sigV: SignatureSchema
})

export const ConnectAuthSchema = z.strictObject({
  t: z.literal('connect-auth'),
  /** Sign_H(encodeFields('GalmaDesk/v1/transcript-signature', ['host', TH])) */
  sigH: SignatureSchema,
  /** Seconds the host will wait for a decision or a password before `reject{timeout}`. A hint for the viewer's countdown. */
  timeoutSec: z.int().min(1).max(C.DECISION_TIMEOUT_MAX_SEC),
  /** True when the host is showing its accept dialog for this request. */
  dialog: z.boolean()
})

export const AcceptSchema = z
  .strictObject({
    t: z.literal('accept'),
    mode: AuthModeSchema,
    permissions: PermissionsSchema,
    /** SRP server proof; present exactly when `mode` is `password`. */
    M2: MacSchema.exactOptional()
  })
  .refine((m) => (m.mode === 'password') === (m.M2 !== undefined), { message: 'M2 is required for password mode only' })

export const RejectSchema = z.strictObject({ t: z.literal('reject'), reason: RejectReasonSchema })

export const AuthStartSchema = z.strictObject({ t: z.literal('auth-start'), A: SrpElementSchema })

export const AuthChallengeSchema = z.strictObject({
  t: z.literal('auth-challenge'),
  salt: b64uSchema(C.SRP_SALT_MIN_BYTES, C.SRP_SALT_MAX_BYTES),
  kdf: ScryptParamsSchema,
  B: SrpElementSchema
})

export const AuthProofSchema = z.strictObject({ t: z.literal('auth-proof'), M1: MacSchema })

export const AuthFailedSchema = z.strictObject({
  t: z.literal('auth-failed'),
  /** Attempts before a delay applies (0 = wait `retryAfterSec`). */
  attemptsLeft: z.int().min(0).max(100),
  /** 0 = another attempt may start now. */
  retryAfterSec: z.int().min(0).max(86_400)
})

export const SdpMessageSchema = z.strictObject({
  t: z.literal('sdp'),
  type: z.enum(['offer', 'answer']),
  /** 1 for the first offer / answer, +1 for every ICE restart. */
  seq: z.int().min(1).max(1_000_000),
  sdp: z.string().min(1).max(C.SDP_MAX_CHARS),
  sig: SignatureSchema,
  /** HMAC-SHA-256 under the SRP session key; mandatory when the session was authorised by password. */
  mac: MacSchema.exactOptional()
})

export const IceMessageSchema = z.strictObject({
  t: z.literal('ice'),
  /** null = end of candidates. */
  candidate: IceCandidateSchema.nullable()
})

export const EndMessageSchema = z.strictObject({ t: z.literal('end'), reason: EndReasonSchema })

export const PeerMessageSchema = z.discriminatedUnion('t', [
  ConnectRequestSchema,
  ConnectAckSchema,
  ConnectOpenSchema,
  ConnectAuthSchema,
  AcceptSchema,
  RejectSchema,
  AuthStartSchema,
  AuthChallengeSchema,
  AuthProofSchema,
  AuthFailedSchema,
  SdpMessageSchema,
  IceMessageSchema,
  EndMessageSchema
])
export type PeerMessage = z.infer<typeof PeerMessageSchema>
export type PeerMessageType = PeerMessage['t']
export type PeerMessageOf<T extends PeerMessageType> = Extract<PeerMessage, { t: T }>
export type ConnectRequest = PeerMessageOf<'connect-request'>
export type ConnectAck = PeerMessageOf<'connect-ack'>
export type ConnectOpen = PeerMessageOf<'connect-open'>
export type ConnectAuth = PeerMessageOf<'connect-auth'>
export type AcceptMessage = PeerMessageOf<'accept'>
export type RejectMessage = PeerMessageOf<'reject'>
export type SdpMessage = PeerMessageOf<'sdp'>
export type IceMessage = PeerMessageOf<'ice'>
export type EndMessage = PeerMessageOf<'end'>

/** Message types each role may SEND. A message of the other role's set is dropped by the receiver. */
export const VIEWER_PEER_MESSAGES: readonly PeerMessageType[] = ['connect-request', 'connect-open', 'auth-start', 'auth-proof', 'sdp', 'ice', 'end']
export const HOST_PEER_MESSAGES: readonly PeerMessageType[] = [
  'connect-ack',
  'connect-auth',
  'accept',
  'reject',
  'auth-challenge',
  'auth-failed',
  'sdp',
  'ice',
  'end'
]

// ───────────────────────────── 3. control channel ─────────────────────────────

export const DisplayInfoSchema = z.strictObject({
  /** Opaque id, stable while the display stays connected. */
  id: z.string().min(1).max(C.DISPLAY_ID_MAX).regex(/^[A-Za-z0-9:_-]+$/),
  label: singleLine(C.DISPLAY_LABEL_MAX),
  primary: z.boolean(),
  /** Size of the captured frame in physical pixels. */
  width: z.int().min(1).max(32_768),
  height: z.int().min(1).max(32_768),
  scaleFactor: z.number().min(0.25).max(8)
})
export type DisplayInfo = z.infer<typeof DisplayInfoSchema>
const DisplayIdSchema = DisplayInfoSchema.shape.id
const DisplayListSchema = z.array(DisplayInfoSchema).min(1).max(C.MAX_DISPLAYS)

/**
 * Contents of `navigator.keyboard.getLayoutMap()`: `KeyboardEvent.code` -> character produced
 * without modifiers. Two machines with equal maps can use the `physical` keyboard mode.
 */
export const KeyboardLayoutSchema = z
  .record(z.string().min(1).max(C.KEY_CODE_MAX), z.string().max(8))
  .refine((map) => Object.keys(map).length <= C.KEYBOARD_LAYOUT_MAX_KEYS, { message: 'too many keys' })
export type KeyboardLayout = z.infer<typeof KeyboardLayoutSchema>

/** True when both maps are present and have exactly the same entries. */
export function sameKeyboardLayout(a: KeyboardLayout | null, b: KeyboardLayout | null): boolean {
  if (!a || !b) return false
  const keys = Object.keys(a)
  if (keys.length === 0 || keys.length !== Object.keys(b).length) return false
  return keys.every((key) => Object.hasOwn(b, key) && a[key] === b[key])
}

const CapabilitiesSchema = z.array(z.string().min(1).max(32)).max(32)

const UInt32Schema = z.int().min(0).max(0xffffffff)
/** File transfer id: positive, odd when allocated by the viewer, even when allocated by the host. */
export const TransferIdSchema = z.int().min(1).max(C.FILE_ID_MAX)
const FileNameSchema = z.string().min(1).max(C.FILE_NAME_MAX).regex(NO_INVISIBLE)
const FileSizeSchema = z.int().min(0).max(C.FILE_MAX_BYTES)
const FsPathSchema = z.string().max(C.FS_PATH_MAX)

export const FileRejectReasonSchema = z.enum([
  'not-permitted', // the `files` permission is off
  'unexpected', // viewer side: the offer does not answer one of its `fs-get` requests
  'too-large',
  'no-space',
  'invalid-name',
  'busy', // too many transfers queued
  'io-error'
])
export type FileRejectReason = z.infer<typeof FileRejectReasonSchema>

export const FileErrorCodeSchema = z.enum(['hash-mismatch', 'size-mismatch', 'no-space', 'io-error'])
export type FileErrorCode = z.infer<typeof FileErrorCodeSchema>

export const FsErrorCodeSchema = z.enum(['not-permitted', 'not-found', 'not-a-directory', 'not-a-file', 'access-denied', 'too-large', 'busy', 'io-error'])
export type FsErrorCode = z.infer<typeof FsErrorCodeSchema>

export const FsEntrySchema = z.strictObject({
  name: z.string().min(1).max(255).regex(NO_INVISIBLE),
  kind: z.enum(['file', 'dir']),
  /** Bytes; 0 for directories. */
  size: z.int().min(0),
  /** Modification time, ms since the Unix epoch (0 when unknown). */
  mtime: z.int().min(0)
})
export type FsEntry = z.infer<typeof FsEntrySchema>

const ChatSchema = z.strictObject({
  t: z.literal('chat'),
  /** Unique per sender within the session. */
  id: z.string().min(1).max(C.CHAT_ID_MAX).regex(/^[A-Za-z0-9_-]+$/),
  text: z.string().min(1).max(C.CHAT_MAX_CHARS),
  /** Sender clock, ms since the Unix epoch. */
  ts: z.int().min(0)
})

const ClipboardSchema = z.strictObject({
  t: z.literal('clipboard'),
  /** One clipboard content = `count` messages with the same `id` and `index` 0..count-1, in order. */
  id: UInt32Schema,
  index: z.int().min(0).max(C.CLIPBOARD_MAX_CHUNKS - 1),
  count: z.int().min(1).max(C.CLIPBOARD_MAX_CHUNKS),
  text: z.string().max(C.CLIPBOARD_CHUNK_CHARS)
})

const FileOfferSchema = z.strictObject({
  t: z.literal('file-offer'),
  id: TransferIdSchema,
  name: FileNameSchema,
  size: FileSizeSchema,
  /** Host only: the `fs-get` request this offer answers. */
  reqId: UInt32Schema.exactOptional()
})
const FileAcceptSchema = z.strictObject({ t: z.literal('file-accept'), id: TransferIdSchema })
const FileRejectSchema = z.strictObject({ t: z.literal('file-reject'), id: TransferIdSchema, reason: FileRejectReasonSchema })
const FileDoneSchema = z.strictObject({ t: z.literal('file-done'), id: TransferIdSchema, sha256: Sha256Schema })
const FileResultSchema = z.strictObject({
  t: z.literal('file-result'),
  id: TransferIdSchema,
  ok: z.boolean(),
  error: FileErrorCodeSchema.exactOptional()
})
const FileCancelSchema = z.strictObject({ t: z.literal('file-cancel'), id: TransferIdSchema })
const ByeSchema = z.strictObject({ t: z.literal('bye'), reason: EndReasonSchema })

/** Messages the HOST sends on `control` (what a viewer accepts). */
export const HostControlMessageSchema = z.discriminatedUnion('t', [
  z.strictObject({
    t: z.literal('hello'),
    v: VersionSchema,
    platform: PlatformSchema,
    displays: DisplayListSchema,
    /** Id of the display being captured. */
    current: DisplayIdSchema,
    permissions: PermissionsSchema,
    keyboardLayout: KeyboardLayoutSchema.nullable(),
    capabilities: CapabilitiesSchema
  }),
  z.strictObject({ t: z.literal('displays'), list: DisplayListSchema, current: DisplayIdSchema }),
  z.strictObject({ t: z.literal('permissions'), permissions: PermissionsSchema }),
  z.strictObject({ t: z.literal('pong'), n: UInt32Schema }),
  z.strictObject({
    t: z.literal('fs-list-result'),
    reqId: UInt32Schema,
    /** Absolute path of the listed directory ('' = the list of drives on Windows). */
    path: FsPathSchema,
    /** Path to pass to `fs-list` to go up, or null at the top. */
    parent: FsPathSchema.nullable(),
    entries: z.array(FsEntrySchema).max(C.FS_LIST_PAGE),
    /** Page number starting at 0; pages of one request arrive in order. */
    seq: z.int().min(0).max(C.FS_LIST_MAX_ENTRIES),
    last: z.boolean(),
    /** Only meaningful on the last page: the directory has more entries than FS_LIST_MAX_ENTRIES. */
    truncated: z.boolean()
  }),
  z.strictObject({ t: z.literal('fs-error'), reqId: UInt32Schema, code: FsErrorCodeSchema }),
  ClipboardSchema,
  ChatSchema,
  FileOfferSchema,
  FileAcceptSchema,
  FileRejectSchema,
  FileDoneSchema,
  FileResultSchema,
  FileCancelSchema,
  ByeSchema
])
export type HostControlMessage = z.infer<typeof HostControlMessageSchema>
export type HostHello = Extract<HostControlMessage, { t: 'hello' }>

/** Messages the VIEWER sends on `control` (what a host accepts). */
export const ViewerControlMessageSchema = z.discriminatedUnion('t', [
  z.strictObject({
    t: z.literal('hello'),
    v: VersionSchema,
    platform: PlatformSchema,
    keyboardLayout: KeyboardLayoutSchema.nullable(),
    capabilities: CapabilitiesSchema
  }),
  z.strictObject({ t: z.literal('select-display'), id: DisplayIdSchema }),
  /** `fps` is the viewer's frame-rate cap; the host applies min(profile.maxFps, fps). */
  z.strictObject({ t: z.literal('quality'), preset: QualityPresetSchema, fps: FpsSchema }),
  /** Informational: the mode the viewer is using now. */
  z.strictObject({ t: z.literal('keyboard-mode'), mode: EffectiveKeyboardModeSchema }),
  z.strictObject({ t: z.literal('action'), name: ActionNameSchema }),
  z.strictObject({ t: z.literal('ping'), n: UInt32Schema }),
  /** `path` null = the host user's home directory. */
  z.strictObject({ t: z.literal('fs-list'), reqId: UInt32Schema, path: FsPathSchema.nullable() }),
  z.strictObject({ t: z.literal('fs-get'), reqId: UInt32Schema, path: FsPathSchema.min(1) }),
  ClipboardSchema,
  ChatSchema,
  FileOfferSchema,
  FileAcceptSchema,
  FileRejectSchema,
  FileDoneSchema,
  FileResultSchema,
  FileCancelSchema,
  ByeSchema
])
export type ViewerControlMessage = z.infer<typeof ViewerControlMessageSchema>
export type ViewerHello = Extract<ViewerControlMessage, { t: 'hello' }>

export type ControlMessage = HostControlMessage | ViewerControlMessage
export type ChatWireMessage = z.infer<typeof ChatSchema>
export type ClipboardChunk = z.infer<typeof ClipboardSchema>
export type FileOffer = z.infer<typeof FileOfferSchema>

// ───────────────────────────── 4. input channel ─────────────────────────────

const Coord = z.number().min(0).max(1)
const WheelDelta = z.number().min(-C.WHEEL_MAX_DELTA).max(C.WHEEL_MAX_DELTA)

/**
 * Viewer -> host. `d` is the id of the display the viewer is looking at; `x`,`y` are normalised to
 * [0,1] over that display's frame, sampled at pixel centres (see src/shared/geometry.ts).
 */
export const InputMessageSchema = z.discriminatedUnion('t', [
  /** pointer move */
  z.strictObject({ t: z.literal('m'), d: DisplayIdSchema, x: Coord, y: Coord }),
  /** button down / up; always carries its position */
  z.strictObject({ t: z.literal('b'), d: DisplayIdSchema, x: Coord, y: Coord, b: MouseButtonSchema, down: z.boolean() }),
  /** wheel, CSS pixels, positive = content moves like `WheelEvent.deltaX/deltaY` (right / down) */
  z.strictObject({ t: z.literal('w'), d: DisplayIdSchema, x: Coord, y: Coord, dx: WheelDelta, dy: WheelDelta }),
  /** physical key by `KeyboardEvent.code`; `mods` = MOD bit mask of the modifier state after the event */
  z.strictObject({
    t: z.literal('k'),
    code: z.string().min(1).max(C.KEY_CODE_MAX).regex(/^[A-Za-z0-9]+$/),
    down: z.boolean(),
    repeat: z.boolean().exactOptional(),
    mods: z.int().min(0).max(C.MOD_MASK)
  }),
  /** literal text (text keyboard mode, IME commits) */
  z.strictObject({ t: z.literal('x'), s: z.string().min(1).max(C.TEXT_INPUT_MAX_CHARS) }),
  /** release every key and button this session holds down */
  z.strictObject({ t: z.literal('r') })
])
export type InputMessage = z.infer<typeof InputMessageSchema>
export type PointerInputMessage = Extract<InputMessage, { t: 'm' | 'b' | 'w' }>
export type KeyInputMessage = Extract<InputMessage, { t: 'k' }>

// ───────────────────────────── 5. file channels ─────────────────────────────

/**
 * The only text frame on a file channel, receiver -> sender: `n` = bytes written to disk so far.
 * Everything the sender puts on the channel is a binary frame of at most FILE_CHUNK_BYTES.
 */
export const FileAckFrameSchema = z.strictObject({ t: z.literal('ack'), n: FileSizeSchema })
export type FileAckFrame = z.infer<typeof FileAckFrameSchema>

export function fileChannelLabel(id: number): string {
  return `${C.CHANNEL_FILE_PREFIX}${id}`
}

/** Transfer id of a data channel label `f:<id>`, or null when the label is not a file channel. */
export function parseFileChannelLabel(label: string): number | null {
  const match = /^f:([1-9][0-9]{0,9})$/.exec(label)
  if (!match) return null
  const id = Number(match[1])
  return id <= C.FILE_ID_MAX ? id : null
}

export type SessionRole = 'viewer' | 'host'

/** Who allocated a transfer id (and therefore sends that file): viewer ids are odd, host ids even. */
export function transferIdOwner(id: number): SessionRole {
  return id % 2 === 1 ? 'viewer' : 'host'
}

/** Next id for `role` after `last` (pass 0 for the first one): 1, 3, 5… for the viewer; 2, 4, 6… for the host. */
export function nextTransferId(role: SessionRole, last: number): number {
  if (last === 0) return role === 'viewer' ? 1 : 2
  return last + 2
}

// ───────────────────────────── helpers ─────────────────────────────

/** UTF-8 size of a string without allocating (lone surrogates count as 3 bytes, like TextEncoder). */
export function utf8ByteLength(text: string): number {
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      bytes += 4
      i++
    } else bytes += 3
  }
  return bytes
}

/** JSON.parse that returns undefined instead of throwing. */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

/**
 * Splits clipboard text into the `clipboard` control messages that carry it. Returns null when the
 * text is larger than CLIPBOARD_MAX_BYTES (UTF-8) and must not be sent. Surrogate pairs are never split.
 */
export function splitClipboardText(id: number, text: string): ClipboardChunk[] | null {
  if (utf8ByteLength(text) > C.CLIPBOARD_MAX_BYTES) return null
  const parts: string[] = []
  let start = 0
  while (start < text.length) {
    let end = Math.min(text.length, start + C.CLIPBOARD_CHUNK_CHARS)
    if (end < text.length && (text.charCodeAt(end - 1) & 0xfc00) === 0xd800) end--
    parts.push(text.slice(start, end))
    start = end
  }
  if (parts.length === 0) parts.push('')
  if (parts.length > C.CLIPBOARD_MAX_CHUNKS) return null
  return parts.map((part, index) => ({ t: 'clipboard', id: id >>> 0, index, count: parts.length, text: part }))
}

/**
 * Reassembles `clipboard` messages. `push` returns the complete text when the last chunk of a
 * content arrives, otherwise null. A chunk that does not continue the content in progress
 * (new id, wrong index, different count) discards it; oversized contents are dropped.
 */
export function createClipboardAssembler(): { push(chunk: ClipboardChunk): string | null; reset(): void } {
  let id = -1
  let count = 0
  let parts: string[] = []
  let bytes = 0
  const reset = (): void => {
    id = -1
    count = 0
    parts = []
    bytes = 0
  }
  return {
    reset,
    push(chunk) {
      if (chunk.index === 0) {
        reset()
        id = chunk.id
        count = chunk.count
      } else if (chunk.id !== id || chunk.count !== count || chunk.index !== parts.length) {
        reset()
        return null
      }
      bytes += utf8ByteLength(chunk.text)
      if (chunk.index >= chunk.count || bytes > C.CLIPBOARD_MAX_BYTES) {
        reset()
        return null
      }
      parts.push(chunk.text)
      if (parts.length < count) return null
      const text = parts.join('')
      reset()
      return text
    }
  }
}
