/**
 * Runtime schemas for the ARGUMENTS of every renderer -> main IPC channel.
 *
 * `src/main/ipc/typed.ts` parses the argument list of each call with the schema registered here
 * before the handler runs; a call that does not parse is rejected and never reaches a service.
 * The maps are typed against `IpcInvokeMap` / `IpcSendMap`, so a channel cannot exist in one place
 * only (and `ipc-schemas.test.ts` checks the keys at run time as well).
 *
 * Convention: a channel takes no argument or exactly one object. Argument types are inferred
 * here and re-used by `ipc.ts`, so the schema and the type cannot drift apart.
 *
 * Never imported by the preload (it would pull zod into the sandboxed bundle for nothing).
 */
import { z } from 'zod'
import * as C from './constants'
import { ConfigPatchSchema } from './config'
import {
  ActionNameSchema,
  AuthModeSchema,
  DeviceIdSchema,
  IceCandidateSchema,
  InputMessageSchema,
  PermissionsSchema,
  Sha256Schema,
  TransferIdSchema
} from './protocol'
import type { IpcInvokeChannel, IpcInvokeMap, IpcSendChannel, IpcSendMap } from './ipc'

// ───────────────────────────── shared pieces ─────────────────────────────

/** Opaque, locally generated id of a session (not the wire `sid`). */
export const SessionIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)

const NO_CONTROL = /^[^\u0000-\u001f\u007f]*$/
const AliasSchema = z.string().max(C.ALIAS_MAX).regex(NO_CONTROL)
const LocalPathSchema = z.string().min(1).max(C.FS_PATH_MAX)

const noArgs = z.tuple([])
const one = <T extends z.ZodType>(schema: T): z.ZodTuple<[T], null> => z.tuple([schema])

// ───────────────────────────── main window ─────────────────────────────

export const SetUnattendedPasswordArgsSchema = z.strictObject({
  /** null removes the password (and switches unattended access off). */
  password: z.string().max(C.PASSWORD_MAX).nullable()
})
export type SetUnattendedPasswordArgs = z.infer<typeof SetUnattendedPasswordArgsSchema>

export const ServerTestArgsSchema = z.strictObject({ url: z.string().max(C.URL_MAX) })
export type ServerTestArgs = z.infer<typeof ServerTestArgsSchema>

export const ConnectStartArgsSchema = z.strictObject({
  /** What the user typed or clicked; main parses it with `parseDeviceId`. */
  id: z.string().max(32),
  /** Connect without capturing local input (the host is not told; it is a viewer-side promise). */
  viewOnly: z.boolean()
})
export type ConnectStartArgs = z.infer<typeof ConnectStartArgsSchema>

export const PeerRefArgsSchema = z.strictObject({ id: DeviceIdSchema })
export type PeerRefArgs = z.infer<typeof PeerRefArgsSchema>

export const PeerUpdateArgsSchema = z.strictObject({
  id: DeviceIdSchema,
  /** '' or null clears the alias. */
  alias: AliasSchema.nullable().exactOptional(),
  favorite: z.boolean().exactOptional()
})
export type PeerUpdateArgs = z.infer<typeof PeerUpdateArgsSchema>

export const CopyTextArgsSchema = z.strictObject({ text: z.string().max(4096) })
export type CopyTextArgs = z.infer<typeof CopyTextArgsSchema>

/** Things main may open outside the app. No free-form URL or path ever crosses the bridge. */
export const OpenTargetSchema = z.enum(['help', 'self-hosting', 'security', 'licenses', 'changelog', 'logs-folder', 'downloads-folder'])
export type OpenTarget = z.infer<typeof OpenTargetSchema>

export const OsPermissionSchema = z.enum(['screen-recording', 'accessibility'])
export type OsPermission = z.infer<typeof OsPermissionSchema>

// ───────────────────────────── sessions, accept, indicator ─────────────────────────────

export const SessionRefArgsSchema = z.strictObject({ sessionId: SessionIdSchema })
export type SessionRefArgs = z.infer<typeof SessionRefArgsSchema>

export const SetPermissionsArgsSchema = z.strictObject({ sessionId: SessionIdSchema, permissions: PermissionsSchema })
export type SetPermissionsArgs = z.infer<typeof SetPermissionsArgsSchema>

export const ChatSendArgsSchema = z.strictObject({ sessionId: SessionIdSchema, text: z.string().min(1).max(C.CHAT_MAX_CHARS) })
export type ChatSendArgs = z.infer<typeof ChatSendArgsSchema>

export const AcceptDecisionSchema = z.strictObject({
  sessionId: SessionIdSchema,
  accept: z.boolean(),
  /** Ignored when `accept` is false. */
  permissions: PermissionsSchema,
  /** Store `permissions` as this viewer's defaults (only honoured for known devices). */
  remember: z.boolean()
})
export type AcceptDecision = z.infer<typeof AcceptDecisionSchema>

export const IndicatorLayoutSchema = z.enum(['expanded', 'collapsed', 'chat'])
export type IndicatorLayout = z.infer<typeof IndicatorLayoutSchema>

// ───────────────────────────── viewer window ─────────────────────────────

export const SubmitPasswordArgsSchema = z.strictObject({
  password: z.string().min(1).max(C.PASSWORD_MAX),
  /** Keep the password (sealed with the OS keyring) for this device after a successful login. */
  remember: z.boolean()
})
export type SubmitPasswordArgs = z.infer<typeof SubmitPasswordArgsSchema>

export const ViewerRetryArgsSchema = z.strictObject({
  want: AuthModeSchema,
  /** Replace the pinned key of this device by the one presented in the attempt that just ended with `identity-changed`. */
  trustNewKey: z.boolean()
})
export type ViewerRetryArgs = z.infer<typeof ViewerRetryArgsSchema>

// ───────────────────────────── WebRTC plumbing (viewer + host engine) ─────────────────────────────

export const LocalDescriptionSchema = z.strictObject({
  type: z.enum(['offer', 'answer']),
  sdp: z.string().min(1).max(C.SDP_MAX_CHARS)
})
export type LocalDescription = z.infer<typeof LocalDescriptionSchema>

export const LocalCandidateSchema = z.strictObject({ candidate: IceCandidateSchema.nullable() })
export type LocalCandidate = z.infer<typeof LocalCandidateSchema>

export const RtcVerifyArgsSchema = z.strictObject({
  /** Certificate the DTLS transport really negotiated: `<fingerprintAlgorithm> <fingerprint>` from RTCStats. */
  fingerprint: z.string().min(1).max(256).regex(NO_CONTROL)
})
export type RtcVerifyArgs = z.infer<typeof RtcVerifyArgsSchema>

const EndReasonArg = z.enum(['hangup', 'cancelled', 'quit', 'timeout', 'protocol-error', 'security-error', 'ice-failed', 'connection-lost', 'capture-failed', 'internal-error'])

export const RtcStatusSchema = z.discriminatedUnion('state', [
  /** ICE went to `disconnected` / `failed` after the session had been connected. */
  z.strictObject({ state: z.literal('reconnecting') }),
  /** Connectivity is back. */
  z.strictObject({ state: z.literal('recovered') }),
  /** The peer sent `bye` on the control channel. */
  z.strictObject({ state: z.literal('peer-bye'), reason: EndReasonArg }),
  /** The renderer cannot go on (capture failed, protocol violation, channel closed…). `detail` is for the log only. */
  z.strictObject({ state: z.literal('failed'), reason: EndReasonArg, detail: z.string().max(300) })
])
export type RtcStatus = z.infer<typeof RtcStatusSchema>

export const ClipboardTextSchema = z.strictObject({
  /** At most CLIPBOARD_MAX_BYTES of UTF-8 (main re-checks the byte size). */
  text: z.string().max(C.CLIPBOARD_MAX_BYTES)
})
export type ClipboardText = z.infer<typeof ClipboardTextSchema>

// ───────────────────────────── host engine ─────────────────────────────

export const SelectDisplayArgsSchema = z.strictObject({ id: z.string().min(1).max(C.DISPLAY_ID_MAX) })
export type SelectDisplayArgs = z.infer<typeof SelectDisplayArgsSchema>

export const HostInputBatchSchema = z.array(InputMessageSchema).min(1).max(C.INPUT_BATCH_MAX)

export const HostActionArgsSchema = z.strictObject({ name: ActionNameSchema })
export type HostActionArgs = z.infer<typeof HostActionArgsSchema>

export const IncomingChatSchema = z.strictObject({
  id: z.string().min(1).max(C.CHAT_ID_MAX),
  text: z.string().min(1).max(C.CHAT_MAX_CHARS),
  ts: z.int().min(0)
})
export type IncomingChat = z.infer<typeof IncomingChatSchema>

// ───────────────────────────── files (viewer + host engine) ─────────────────────────────

export const FileOpenReadArgsSchema = z.strictObject({ id: TransferIdSchema, path: LocalPathSchema })
export type FileOpenReadArgs = z.infer<typeof FileOpenReadArgsSchema>

export const FileReadArgsSchema = z.strictObject({
  id: TransferIdSchema,
  /** Must equal the number of bytes read so far (reads are sequential). */
  offset: z.int().min(0).max(C.FILE_MAX_BYTES),
  length: z.int().min(1).max(C.FILE_IPC_BLOCK_BYTES)
})
export type FileReadArgs = z.infer<typeof FileReadArgsSchema>

export const FileRefArgsSchema = z.strictObject({ id: TransferIdSchema })
export type FileRefArgs = z.infer<typeof FileRefArgsSchema>

export const FileOpenWriteArgsSchema = z.strictObject({
  id: TransferIdSchema,
  /** Name proposed by the peer; main sanitises it. */
  name: z.string().min(1).max(C.FILE_NAME_MAX),
  size: z.int().min(0).max(C.FILE_MAX_BYTES)
})
export type FileOpenWriteArgs = z.infer<typeof FileOpenWriteArgsSchema>

export const FileWriteArgsSchema = z.strictObject({
  id: TransferIdSchema,
  data: z.instanceof(Uint8Array).refine((bytes) => bytes.byteLength >= 1 && bytes.byteLength <= C.FILE_IPC_BLOCK_BYTES, { message: 'block size out of range' })
})
export type FileWriteArgs = z.infer<typeof FileWriteArgsSchema>

export const FileCloseWriteArgsSchema = z.strictObject({ id: TransferIdSchema, sha256: Sha256Schema })
export type FileCloseWriteArgs = z.infer<typeof FileCloseWriteArgsSchema>

/** `files:grant` (sent by the preload only): absolute local path of a file the user dropped. */
export const FileGrantArgsSchema = z.strictObject({ path: LocalPathSchema.regex(/^[^\u0000]*$/) })
export type FileGrantArgs = z.infer<typeof FileGrantArgsSchema>

export const FileListArgsSchema = z.strictObject({
  /** null = the user's home directory; '' = the list of drives (Windows). */
  path: z.string().max(C.FS_PATH_MAX).nullable()
})
export type FileListArgs = z.infer<typeof FileListArgsSchema>

// ───────────────────────────── the maps ─────────────────────────────

type InvokeSchemas = { readonly [K in IpcInvokeChannel]: z.ZodType<IpcInvokeMap[K]['args']> }
type SendSchemas = { readonly [K in IpcSendChannel]: z.ZodType<IpcSendMap[K]> }

export const IPC_INVOKE_SCHEMAS: InvokeSchemas = {
  'app:getInfo': noArgs,

  'main:getInit': noArgs,
  'config:update': one(ConfigPatchSchema),
  'security:setUnattendedPassword': one(SetUnattendedPasswordArgsSchema),
  'device:setIncomingPaused': one(z.strictObject({ paused: z.boolean() })),
  'server:test': one(ServerTestArgsSchema),
  'server:reconnect': noArgs,
  'peers:update': one(PeerUpdateArgsSchema),
  'peers:remove': one(PeerRefArgsSchema),
  'peers:forgetKey': one(PeerRefArgsSchema),
  'connect:start': one(ConnectStartArgsSchema),
  'system:copyText': one(CopyTextArgsSchema),
  'system:readDeviceIdFromClipboard': noArgs,
  'system:open': one(z.strictObject({ target: OpenTargetSchema })),
  'system:openOsPermission': one(z.strictObject({ permission: OsPermissionSchema })),

  'sessions:end': one(SessionRefArgsSchema),
  'sessions:setPermissions': one(SetPermissionsArgsSchema),
  'chat:send': one(ChatSendArgsSchema),

  'accept:getInit': noArgs,
  'accept:respond': one(AcceptDecisionSchema),

  'indicator:getInit': noArgs,
  'indicator:setLayout': one(z.strictObject({ layout: IndicatorLayoutSchema })),

  'viewer:getInit': noArgs,
  'viewer:submitPassword': one(SubmitPasswordArgsSchema),
  'viewer:end': noArgs,
  'viewer:retry': one(ViewerRetryArgsSchema),

  'host:getInit': noArgs,
  'host:selectDisplay': one(SelectDisplayArgsSchema),

  'rtc:begin': noArgs,
  'rtc:sendDescription': one(LocalDescriptionSchema),
  'rtc:verify': one(RtcVerifyArgsSchema),

  'files:pick': noArgs,
  'files:showInFolder': one(FileRefArgsSchema),
  'files:list': one(FileListArgsSchema),
  'files:openRead': one(FileOpenReadArgsSchema),
  'files:read': one(FileReadArgsSchema),
  'files:closeRead': one(FileRefArgsSchema),
  'files:openWrite': one(FileOpenWriteArgsSchema),
  'files:write': one(FileWriteArgsSchema),
  'files:closeWrite': one(FileCloseWriteArgsSchema)
}

export const IPC_SEND_SCHEMAS: SendSchemas = {
  'rtc:candidate': one(LocalCandidateSchema),
  'rtc:status': one(RtcStatusSchema),
  'session:clipboard': one(ClipboardTextSchema),
  'files:abort': one(FileRefArgsSchema),
  'files:grant': one(FileGrantArgsSchema),
  'viewer:permissions': one(z.strictObject({ permissions: PermissionsSchema })),
  'host:input': one(HostInputBatchSchema),
  'host:action': one(HostActionArgsSchema),
  'host:chat': one(IncomingChatSchema)
}
