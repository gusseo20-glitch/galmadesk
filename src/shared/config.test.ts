import { describe, expect, it } from 'vitest'
import { randomBytes } from 'node:crypto'
import { b64u } from '@core/encoding'
import { createVerifier } from '@core/password-auth'
import * as C from './constants'
import {
  AppConfigSchema,
  ConfigPatchSchema,
  PublicConfigSchema,
  UnattendedCredentialsSchema,
  applyPatch,
  defaultConfig,
  effectiveServerUrl,
  loadConfig,
  resolveLanguage,
  sanitizeDeviceName,
  toPublic,
  unattendedOffered,
  withUnattended,
  type AppConfig,
  type UnattendedCredentials
} from './config'

const env = { deviceName: 'pc-salon' }
const credentials = (): UnattendedCredentials => ({
  salt: b64u(randomBytes(16)),
  verifier: b64u(randomBytes(384)),
  kdf: { N: 65536, r: 8, p: 1 },
  changedAt: 1_767_000_000_000
})

function patched(config: AppConfig, patch: unknown): AppConfig {
  const result = applyPatch(config, patch)
  if (!result.ok) throw new Error(result.issues.join('; '))
  return result.config
}

describe('defaults', () => {
  it('are exactly the documented ones', () => {
    expect(defaultConfig(env)).toEqual({
      general: { language: 'system', theme: 'system', deviceName: 'pc-salon', autostart: false, onClose: 'tray' },
      security: {
        allowInteractive: true,
        requestTimeoutSec: 60,
        allowUnattended: false,
        unattended: null,
        defaultPermissions: { control: true, clipboard: true, files: true },
        unattendedPermissions: { control: true, clipboard: true, files: true },
        allowlist: [],
        blocklist: []
      },
      network: { serverUrl: '', iceServers: [], relayOnly: false, localServer: { enabled: false, port: 42562 } },
      viewer: { quality: 'auto', codec: 'auto', fps: 30, fit: 'window', keyboardMode: 'auto', startFullscreen: false }
    })
    expect(C.DEFAULT_SIGNALING_PORT).toBe(42562)
  })

  it('validate against the schema and survive a JSON round trip unchanged', () => {
    const config = defaultConfig(env)
    expect(AppConfigSchema.parse(JSON.parse(JSON.stringify(config)))).toEqual(config)
    expect(loadConfig(JSON.parse(JSON.stringify(config)), env)).toEqual({ config, status: 'ok', issues: [] })
  })

  it('derive a usable device name from any host name', () => {
    expect(sanitizeDeviceName('  mi\tpc\n')).toBe('mi pc')
    expect(sanitizeDeviceName('')).toBe('GalmaDesk')
    expect(sanitizeDeviceName('x'.repeat(100))).toHaveLength(C.DEVICE_NAME_MAX)
    expect(defaultConfig({ deviceName: '\u0000' }).general.deviceName).toBe('GalmaDesk')
  })
})

describe('applyPatch', () => {
  it('merges objects key by key and replaces arrays', () => {
    const base = patched(defaultConfig(env), { security: { blocklist: ['111111111', '222222222'] } })
    const next = patched(base, {
      general: { theme: 'dark' },
      security: { defaultPermissions: { files: false }, blocklist: ['333333333'] },
      network: { localServer: { enabled: true } },
      viewer: { fps: 60, quality: 'smooth' }
    })
    expect(next.general).toEqual({ ...base.general, theme: 'dark' })
    expect(next.security.defaultPermissions).toEqual({ control: true, clipboard: true, files: false })
    expect(next.security.unattendedPermissions).toEqual(base.security.unattendedPermissions)
    expect(next.security.blocklist).toEqual(['333333333'])
    expect(next.network.localServer).toEqual({ enabled: true, port: 42562 })
    expect(next.viewer).toEqual({ ...base.viewer, fps: 60, quality: 'smooth' })
    expect(base.security.blocklist).toEqual(['111111111', '222222222']) // the input is not modified
  })

  it('normalises values', () => {
    const next = patched(defaultConfig(env), {
      general: { deviceName: '  Portátil de Ana  ' },
      security: { allowlist: ['123456789', '123456789', '987654321'] },
      network: { serverUrl: ' wss://Signal.Example.org ' }
    })
    expect(next.general.deviceName).toBe('Portátil de Ana')
    expect(next.security.allowlist).toEqual(['123456789', '987654321'])
    expect(next.network.serverUrl).toBe('wss://signal.example.org/ws')
    expect(patched(next, { network: { serverUrl: '' } }).network.serverUrl).toBe('')
  })

  it('rejects invalid values, unknown keys and anything that touches the verifier', () => {
    const base = defaultConfig(env)
    const bad: unknown[] = [
      { general: { theme: 'pink' } },
      { general: { deviceName: '   ' } },
      { general: { deviceName: 'a\nb' } },
      { general: { nope: 1 } },
      { security: { requestTimeoutSec: 45 } },
      { security: { unattended: null } },
      { security: { unattended: credentials() } },
      { security: { allowlist: ['12345'] } },
      { security: { defaultPermissions: { audio: true } } },
      { network: { serverUrl: 'https://example.org' } },
      { network: { localServer: { port: 80 } } },
      { network: { iceServers: [{ urls: ['http://x'] }] } },
      { viewer: { fps: 24 } },
      { viewer: { keyboardMode: 'translate' } },
      { version: 2 },
      { general: { theme: undefined } },
      'nope',
      null
    ]
    for (const patch of bad) {
      const result = applyPatch(base, patch)
      expect(result.ok, JSON.stringify(patch)).toBe(false)
      if (!result.ok) expect(result.issues.length).toBeGreaterThan(0)
    }
    expect(ConfigPatchSchema.safeParse({}).success).toBe(true)
    expect(applyPatch(base, {})).toEqual({ ok: true, config: base })
  })
})

describe('unattended credentials', () => {
  it('a verifier made by the core SRP code is storable; the public view never contains it', async () => {
    const record = await createVerifier('correct horse battery', { N: 2 ** 14, r: 8, p: 1 })
    const stored = UnattendedCredentialsSchema.parse({ salt: record.salt, verifier: record.verifier, kdf: record.kdf, changedAt: 1_767_000_000_000 })
    const base = patched(defaultConfig(env), { security: { allowUnattended: true } })
    expect(unattendedOffered(base)).toBe(false) // enabled but no password yet
    const config = withUnattended(base, stored)
    expect(AppConfigSchema.safeParse(config).success).toBe(true)
    expect(unattendedOffered(config)).toBe(true)

    const pub = toPublic(config)
    expect(pub.security.unattended).toEqual({ changedAt: 1_767_000_000_000 })
    expect(PublicConfigSchema.safeParse(pub).success).toBe(true)
    const text = JSON.stringify(pub)
    expect(text).not.toContain(record.salt)
    expect(text).not.toContain(record.verifier)
    expect(text).not.toContain('kdf')
    expect(toPublic(base).security.unattended).toBeNull()

    // a later patch keeps the verifier; removing the password switches the feature off
    const later = patched(config, { security: { allowInteractive: false } })
    expect(later.security.unattended).toEqual(stored)
    const removed = withUnattended(later, null)
    expect(removed.security.unattended).toBeNull()
    expect(removed.security.allowUnattended).toBe(false)
  })

  it('toPublic returns copies', () => {
    const config = patched(defaultConfig(env), { security: { blocklist: ['111111111'] }, network: { iceServers: [{ urls: ['stun:stun.example.org'] }] } })
    const pub = toPublic(config)
    pub.security.blocklist.push('222222222')
    pub.security.defaultPermissions.control = false
    pub.network.iceServers[0]!.urls.push('stun:other')
    pub.network.localServer.enabled = true
    expect(config.security.blocklist).toEqual(['111111111'])
    expect(config.security.defaultPermissions.control).toBe(true)
    expect(config.network.iceServers[0]!.urls).toEqual(['stun:stun.example.org'])
    expect(config.network.localServer.enabled).toBe(false)
  })
})

describe('loadConfig', () => {
  it('no file: defaults', () => {
    const loaded = loadConfig(undefined, env)
    expect(loaded.config).toEqual(defaultConfig(env))
    expect(loaded.status).toBe('migrated')
  })

  it('missing and unknown keys are a migration, not an error', () => {
    const file = {
      general: { language: 'en', theme: 'dark', deviceName: 'old', autostart: true, onClose: 'quit', closeToTray: true },
      network: { serverUrl: 'wss://signal.example.org/ws' },
      telemetry: { enabled: true }
    }
    const loaded = loadConfig(file, env)
    expect(loaded.status).toBe('migrated')
    expect(loaded.config.general).toEqual({ language: 'en', theme: 'dark', deviceName: 'old', autostart: true, onClose: 'quit' })
    expect(loaded.config.network).toEqual({ ...defaultConfig(env).network, serverUrl: 'wss://signal.example.org/ws' })
    expect(loaded.config.security).toEqual(defaultConfig(env).security)
    expect(loaded.issues.join('\n')).toContain('general.closeToTray')
    expect(loaded.issues.join('\n')).toContain('telemetry')
    expect(AppConfigSchema.safeParse(loaded.config).success).toBe(true)
  })

  it('invalid values are replaced one by one and reported as invalid', () => {
    const good = credentials()
    const file = {
      ...defaultConfig(env),
      general: { ...defaultConfig(env).general, theme: 'neon', deviceName: 'ok name' },
      security: {
        ...defaultConfig(env).security,
        allowUnattended: true,
        unattended: { ...good, verifier: 'AAAA' },
        blocklist: ['111111111'],
        defaultPermissions: { control: 'yes', clipboard: false, files: false }
      },
      network: { ...defaultConfig(env).network, localServer: { enabled: true, port: 'x' } }
    }
    const loaded = loadConfig(file, env)
    expect(loaded.status).toBe('invalid')
    expect(loaded.config.general.theme).toBe('system')
    expect(loaded.config.general.deviceName).toBe('ok name')
    expect(loaded.config.security.blocklist).toEqual(['111111111'])
    expect(loaded.config.security.defaultPermissions).toEqual({ control: true, clipboard: false, files: false })
    expect(loaded.config.network.localServer).toEqual({ enabled: true, port: 42562 })
    // a broken verifier fails closed
    expect(loaded.config.security.unattended).toBeNull()
    expect(loaded.config.security.allowUnattended).toBe(false)
    // notes name paths but never values
    expect(loaded.issues.join('\n')).not.toContain('AAAA')
    expect(loaded.issues.join('\n')).toContain('security.unattended')
  })

  it('garbage becomes defaults', () => {
    for (const raw of [null, 42, 'text', [], [1, 2]]) {
      const loaded = loadConfig(raw, env)
      expect(loaded.status, JSON.stringify(raw)).toBe('invalid')
      expect(loaded.config).toEqual(defaultConfig(env))
    }
    const sections = loadConfig({ general: 'x', security: 3, network: [], viewer: null }, env)
    expect(sections.status).toBe('invalid')
    expect(sections.config).toEqual(defaultConfig(env))
  })

  it('keeps a valid verifier', () => {
    const stored = credentials()
    const config = withUnattended(patched(defaultConfig(env), { security: { allowUnattended: true } }), stored)
    const loaded = loadConfig(JSON.parse(JSON.stringify(config)), env)
    expect(loaded.status).toBe('ok')
    expect(loaded.config.security.unattended).toEqual(stored)
  })
})

describe('derived values', () => {
  it('effective server URL: env, then config, then local server, then build default', () => {
    const base = defaultConfig(env)
    const none = { override: null, buildDefault: '' }
    expect(effectiveServerUrl(base, none)).toEqual({ url: '', source: 'none' })
    expect(effectiveServerUrl(base, { override: null, buildDefault: 'wss://default.example.org' })).toEqual({ url: 'wss://default.example.org/ws', source: 'build-default' })
    const local = patched(base, { network: { localServer: { enabled: true, port: 50000 } } })
    expect(effectiveServerUrl(local, { override: null, buildDefault: 'wss://default.example.org' })).toEqual({ url: 'ws://127.0.0.1:50000/ws', source: 'local-server' })
    const configured = patched(local, { network: { serverUrl: 'wss://mine.example.org' } })
    expect(effectiveServerUrl(configured, none)).toEqual({ url: 'wss://mine.example.org/ws', source: 'config' })
    expect(effectiveServerUrl(configured, { override: 'ws://127.0.0.1:9999/ws', buildDefault: '' })).toEqual({ url: 'ws://127.0.0.1:9999/ws', source: 'env' })
    expect(effectiveServerUrl(configured, { override: 'not a url', buildDefault: '' }).source).toBe('config')
  })

  it('language: override, explicit setting, then the OS locale (Spanish unless English)', () => {
    expect(resolveLanguage('system', 'es-ES')).toBe('es')
    expect(resolveLanguage('system', 'en-GB')).toBe('en')
    expect(resolveLanguage('system', 'fr-FR')).toBe('es')
    expect(resolveLanguage('en', 'es-ES')).toBe('en')
    expect(resolveLanguage('es', 'en-US', 'en')).toBe('en')
    expect(resolveLanguage('en', 'en-US', 'klingon')).toBe('en')
  })
})
