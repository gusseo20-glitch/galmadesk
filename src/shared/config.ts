/**
 * Application settings (`config.json` in the userData directory).
 *
 *   AppConfig     what main keeps on disk, including the unattended-access verifier
 *   PublicConfig  what renderers may see: the same without salt / verifier / KDF parameters
 *   ConfigPatch   deep-partial of the user-editable part (everything except `security.unattended`,
 *                 which only changes through the `security:setUnattendedPassword` IPC call)
 *
 * This file is pure (no I/O): the config store in main reads / writes the file and calls these
 * helpers. Isomorphic: no node:, no electron, no DOM.
 */
import { z } from 'zod'
import * as C from './constants'
import {
  CodecSchema,
  DeviceIdSchema,
  FitModeSchema,
  FpsSchema,
  IceServersSchema,
  KeyboardModeSchema,
  PermissionsSchema,
  QualityPresetSchema,
  ScryptParamsSchema,
  b64uSchema,
  normalizeServerUrl
} from './protocol'

// ───────────────────────────── schema ─────────────────────────────

export const LanguageSettingSchema = z.enum(['system', 'es', 'en'])
export type LanguageSetting = z.infer<typeof LanguageSettingSchema>

export const ThemeSettingSchema = z.enum(['system', 'light', 'dark'])
export type ThemeSetting = z.infer<typeof ThemeSettingSchema>

export const OnCloseSchema = z.enum(['tray', 'quit'])
export type OnClose = z.infer<typeof OnCloseSchema>

export const RequestTimeoutSchema = z.union([z.literal(30), z.literal(60), z.literal(120)])
export type RequestTimeoutSec = z.infer<typeof RequestTimeoutSchema>

const NO_CONTROL = /^[^\u0000-\u001f\u007f]*$/

/** 1..64 characters, single line, trimmed. */
export const DeviceNameSettingSchema = z
  .string()
  .max(C.DEVICE_NAME_MAX * 2)
  .regex(NO_CONTROL)
  .transform((value) => value.trim())
  .pipe(z.string().min(1).max(C.DEVICE_NAME_MAX))

/** '' (not configured) or a ws:// / wss:// URL, stored in the canonical form of `normalizeServerUrl`. */
export const ServerUrlSettingSchema = z
  .string()
  .max(C.URL_MAX)
  .transform((value, ctx) => {
    if (value.trim() === '') return ''
    const normalized = normalizeServerUrl(value)
    if (normalized === null) {
      ctx.issues.push({ code: 'custom', message: 'not a ws:// or wss:// URL', input: value })
      return z.NEVER
    }
    return normalized
  })

/** Device id list without duplicates (first occurrence wins). */
export const DeviceIdListSchema = z
  .array(DeviceIdSchema)
  .max(C.LIST_MAX_IDS)
  .transform((ids) => [...new Set(ids)])

/** SRP verifier of the unattended-access password. Never leaves the main process. */
export const UnattendedCredentialsSchema = z.strictObject({
  salt: b64uSchema(C.SRP_SALT_MIN_BYTES, C.SRP_SALT_MAX_BYTES),
  verifier: b64uSchema(C.SRP_ELEMENT_BYTES),
  kdf: ScryptParamsSchema,
  /** ms since the Unix epoch */
  changedAt: z.int().min(0)
})
export type UnattendedCredentials = z.infer<typeof UnattendedCredentialsSchema>

const GeneralSchema = z.strictObject({
  language: LanguageSettingSchema,
  theme: ThemeSettingSchema,
  deviceName: DeviceNameSettingSchema,
  autostart: z.boolean(),
  onClose: OnCloseSchema
})

const SecurityEditableShape = {
  /** Incoming requests show the accept dialog. */
  allowInteractive: z.boolean(),
  requestTimeoutSec: RequestTimeoutSchema,
  /** Password access is offered only when this is true AND a password is set. */
  allowUnattended: z.boolean(),
  /** Pre-selected in the accept dialog. */
  defaultPermissions: PermissionsSchema,
  /** Granted to sessions authorised by password. */
  unattendedPermissions: PermissionsSchema,
  /** When not empty, only these ids may request a connection. */
  allowlist: DeviceIdListSchema,
  /** Requests from these ids are rejected without a dialog. Checked before the allow list. */
  blocklist: DeviceIdListSchema
}

const SecuritySchema = z.strictObject({
  ...SecurityEditableShape,
  unattended: UnattendedCredentialsSchema.nullable()
})

const LocalServerSchema = z.strictObject({
  enabled: z.boolean(),
  port: z.int().min(1024).max(65535)
})

const NetworkSchema = z.strictObject({
  serverUrl: ServerUrlSettingSchema,
  /** Extra ICE servers of the user, used in addition to the ones the signaling server hands out. */
  iceServers: IceServersSchema,
  /** `iceTransportPolicy: 'relay'`. */
  relayOnly: z.boolean(),
  localServer: LocalServerSchema
})

const ViewerSchema = z.strictObject({
  quality: QualityPresetSchema,
  codec: CodecSchema,
  /** Frame-rate cap this device asks hosts for. */
  fps: FpsSchema,
  fit: FitModeSchema,
  keyboardMode: KeyboardModeSchema,
  startFullscreen: z.boolean()
})

export const AppConfigSchema = z.strictObject({
  general: GeneralSchema,
  security: SecuritySchema,
  network: NetworkSchema,
  viewer: ViewerSchema
})
export type AppConfig = z.infer<typeof AppConfigSchema>

// ───────────────────────────── public view ─────────────────────────────

export const PublicSecuritySchema = z.strictObject({
  ...SecurityEditableShape,
  /** Non-null when an unattended password is set; never contains the verifier. */
  unattended: z.strictObject({ changedAt: z.int().min(0) }).nullable()
})

export const PublicConfigSchema = z.strictObject({
  general: GeneralSchema,
  security: PublicSecuritySchema,
  network: NetworkSchema,
  viewer: ViewerSchema
})
export type PublicConfig = z.infer<typeof PublicConfigSchema>

export function toPublic(config: AppConfig): PublicConfig {
  const { unattended, ...security } = config.security
  return {
    general: { ...config.general },
    security: {
      ...security,
      defaultPermissions: { ...security.defaultPermissions },
      unattendedPermissions: { ...security.unattendedPermissions },
      allowlist: [...security.allowlist],
      blocklist: [...security.blocklist],
      unattended: unattended ? { changedAt: unattended.changedAt } : null
    },
    network: {
      ...config.network,
      iceServers: config.network.iceServers.map((server) => ({ ...server, urls: [...server.urls] })),
      localServer: { ...config.network.localServer }
    },
    viewer: { ...config.viewer }
  }
}

/** True when password access is offered to viewers right now. */
export function unattendedOffered(config: AppConfig): boolean {
  return config.security.allowUnattended && config.security.unattended !== null
}

// ───────────────────────────── patch ─────────────────────────────

type ExactPartialShape<S extends z.ZodRawShape> = { [K in keyof S]: z.ZodExactOptional<S[K]> }

function exactPartial<S extends z.ZodRawShape>(shape: S): ExactPartialShape<S> {
  const out: Record<string, unknown> = {}
  for (const [key, schema] of Object.entries(shape)) out[key] = (schema as z.ZodType).exactOptional()
  return out as ExactPartialShape<S>
}

const PermissionsPatchSchema = z.strictObject(exactPartial(PermissionsSchema.shape))

/**
 * What `config:update` accepts. Objects merge key by key, arrays (`allowlist`, `blocklist`,
 * `iceServers`) are replaced as a whole. `security.unattended` is not patchable.
 */
export const ConfigPatchSchema = z.strictObject({
  general: z.strictObject(exactPartial(GeneralSchema.shape)).exactOptional(),
  security: z
    .strictObject({
      ...exactPartial(SecurityEditableShape),
      defaultPermissions: PermissionsPatchSchema.exactOptional(),
      unattendedPermissions: PermissionsPatchSchema.exactOptional()
    })
    .exactOptional(),
  network: z
    .strictObject({
      ...exactPartial(NetworkSchema.shape),
      localServer: z.strictObject(exactPartial(LocalServerSchema.shape)).exactOptional()
    })
    .exactOptional(),
  viewer: z.strictObject(exactPartial(ViewerSchema.shape)).exactOptional()
})
export type ConfigPatch = z.infer<typeof ConfigPatchSchema>

export type ConfigResult = { ok: true; config: AppConfig } | { ok: false; issues: string[] }

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function mergeDeep(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue
    const current = out[key]
    out[key] = isPlainObject(value) && isPlainObject(current) ? mergeDeep(current, value) : value
  }
  return out
}

function issueList(error: z.ZodError): string[] {
  return error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
}

/**
 * Returns a new config with `patch` applied, validated and normalised (trimmed name, canonical
 * server URL, de-duplicated lists). The patch itself is validated first, so `security.unattended`
 * or unknown keys make it fail. `config` is not modified.
 */
export function applyPatch(config: AppConfig, patch: unknown): ConfigResult {
  const parsedPatch = ConfigPatchSchema.safeParse(patch)
  if (!parsedPatch.success) return { ok: false, issues: issueList(parsedPatch.error) }
  const merged = mergeDeep(config as unknown as Record<string, unknown>, parsedPatch.data as Record<string, unknown>)
  const parsed = AppConfigSchema.safeParse(merged)
  return parsed.success ? { ok: true, config: parsed.data } : { ok: false, issues: issueList(parsed.error) }
}

/** Sets or clears the unattended-access verifier. Clearing also switches `allowUnattended` off. */
export function withUnattended(config: AppConfig, credentials: UnattendedCredentials | null): AppConfig {
  return {
    ...config,
    security: {
      ...config.security,
      unattended: credentials ? UnattendedCredentialsSchema.parse(credentials) : null,
      allowUnattended: credentials ? config.security.allowUnattended : false
    }
  }
}

// ───────────────────────────── defaults and loading ─────────────────────────────

/** Makes an OS host name usable as a device name (single line, at most 64 characters, never empty). */
export function sanitizeDeviceName(name: string): string {
  const clean = name.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, C.DEVICE_NAME_MAX).trim()
  return clean === '' ? C.APP_NAME : clean
}

/** Defaults of a fresh install. `deviceName` is the OS host name. */
export function defaultConfig(env: { deviceName: string }): AppConfig {
  return {
    general: {
      language: 'system',
      theme: 'system',
      deviceName: sanitizeDeviceName(env.deviceName),
      autostart: false,
      onClose: 'tray'
    },
    security: {
      allowInteractive: true,
      requestTimeoutSec: C.DEFAULT_REQUEST_TIMEOUT_SEC,
      allowUnattended: false,
      unattended: null,
      defaultPermissions: { control: true, clipboard: true, files: true },
      unattendedPermissions: { control: true, clipboard: true, files: true },
      allowlist: [],
      blocklist: []
    },
    network: {
      serverUrl: '',
      iceServers: [],
      relayOnly: false,
      localServer: { enabled: false, port: C.DEFAULT_SIGNALING_PORT }
    },
    viewer: {
      quality: 'auto',
      codec: 'auto',
      fps: 30,
      fit: 'window',
      keyboardMode: 'auto',
      startFullscreen: false
    }
  }
}

export interface LoadedConfig {
  config: AppConfig
  /**
   *  ok        the input was a complete, valid config
   *  migrated  only additions / removals of keys were needed (older or newer file): just save it
   *  invalid   the input was not an object, or values had to be discarded: keep a copy of the
   *            original as `config.invalid-<timestamp>.json`, then save the repaired config
   */
  status: 'ok' | 'migrated' | 'invalid'
  /** Human-readable notes for the log (paths only, never values). */
  issues: string[]
}

/** Deep equality of JSON values, insensitive to key order. */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, index) => sameJson(item, b[index]))
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && sameJson(a[key], b[key]))
}

function salvage(schema: z.ZodObject, input: unknown, defaults: Record<string, unknown>, path: string, out: { issues: string[]; discarded: boolean; changed: boolean }): Record<string, unknown> {
  if (!isPlainObject(input)) {
    if (input !== undefined) {
      out.discarded = true
      out.issues.push(`${path || '(root)'}: not an object, defaults used`)
    } else {
      out.changed = true
      out.issues.push(`${path || '(root)'}: missing, defaults used`)
    }
    return defaults
  }
  const result: Record<string, unknown> = {}
  const shape = schema.shape as Record<string, z.ZodType>
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(shape, key)) {
      out.changed = true
      out.issues.push(`${path}${key}: unknown key dropped`)
    }
  }
  for (const [key, field] of Object.entries(shape)) {
    const fallback = defaults[key]
    const where = `${path}${key}`
    if (!Object.hasOwn(input, key)) {
      out.changed = true
      out.issues.push(`${where}: missing, default used`)
      result[key] = fallback
    } else if (field instanceof z.ZodObject && isPlainObject(fallback)) {
      result[key] = salvage(field, input[key], fallback, `${where}.`, out)
    } else {
      const parsed = field.safeParse(input[key])
      if (parsed.success) result[key] = parsed.data
      else {
        out.discarded = true
        out.issues.push(`${where}: invalid value discarded, default used`)
        result[key] = fallback
      }
    }
  }
  return result
}

/**
 * Turns whatever was read from `config.json` (or `undefined` when there is no file) into a valid
 * config: valid values are kept, missing ones get defaults, unknown keys are dropped, invalid
 * values are replaced by their defaults. An invalid `security.unattended` becomes null, which
 * switches unattended access off (fail closed).
 */
export function loadConfig(raw: unknown, env: { deviceName: string }): LoadedConfig {
  const defaults = defaultConfig(env)
  if (raw === undefined) return { config: defaults, status: 'migrated', issues: ['no config file, defaults used'] }
  const strict = AppConfigSchema.safeParse(raw)
  if (strict.success && sameJson(strict.data, raw)) return { config: strict.data, status: 'ok', issues: [] }
  const out = { issues: [] as string[], discarded: false, changed: false }
  const salvaged = salvage(AppConfigSchema, raw, defaults as unknown as Record<string, unknown>, '', out)
  const parsed = AppConfigSchema.safeParse(salvaged)
  if (!parsed.success) {
    return { config: defaults, status: 'invalid', issues: [...out.issues, ...issueList(parsed.error), 'defaults used'] }
  }
  let config = parsed.data
  if (config.security.unattended === null && config.security.allowUnattended) config = withUnattended(config, null)
  if (out.issues.length === 0) out.issues.push('values normalised')
  return { config, status: out.discarded ? 'invalid' : 'migrated', issues: out.issues }
}

// ───────────────────────────── derived values ─────────────────────────────

export type ServerUrlSource = 'env' | 'config' | 'local-server' | 'build-default' | 'none'

/**
 * The signaling URL the app uses: GALMADESK_SERVER_URL -> `network.serverUrl` -> the embedded local
 * server when it is enabled -> the build-time default (GALMADESK_DEFAULT_SERVER) -> unconfigured.
 * Returned URLs are canonical; an unusable override is skipped.
 */
export function effectiveServerUrl(config: AppConfig, env: { override: string | null; buildDefault: string }): { url: string; source: ServerUrlSource } {
  const override = env.override ? normalizeServerUrl(env.override) : null
  if (override) return { url: override, source: 'env' }
  if (config.network.serverUrl !== '') return { url: config.network.serverUrl, source: 'config' }
  if (config.network.localServer.enabled) {
    return { url: `ws://127.0.0.1:${config.network.localServer.port}${C.SIGNALING_PATH}`, source: 'local-server' }
  }
  const fallback = env.buildDefault ? normalizeServerUrl(env.buildDefault) : null
  if (fallback) return { url: fallback, source: 'build-default' }
  return { url: '', source: 'none' }
}

/**
 * UI language: the GALMADESK_LANG override, else the setting; `system` is Spanish unless the OS
 * locale is English.
 */
export function resolveLanguage(setting: LanguageSetting, osLocale: string, override: string | null = null): 'es' | 'en' {
  if (override === 'es' || override === 'en') return override
  if (setting !== 'system') return setting
  return osLocale.toLowerCase().startsWith('en') ? 'en' : 'es'
}

/** Permissions a host grants given what its user ticked and what this machine can do. */
export function clampPermissions(wanted: z.infer<typeof PermissionsSchema>, limits: { control: boolean }): z.infer<typeof PermissionsSchema> {
  return { control: wanted.control && limits.control, clipboard: wanted.clipboard, files: wanted.files }
}
