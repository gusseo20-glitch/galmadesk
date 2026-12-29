/**
 * ConfigStore: `config.json` in the userData directory (ARCHITECTURE.md 6.6).
 * All rules (defaults, salvage, patch validation) live in src/shared/config.ts; this file does the I/O.
 *
 * CONTRACT-CHANGELOG A7: the file is read once, at start, and never again. The `security` section is
 * sealed: the sidecar `config.seal` holds its MAC, rewritten with every change made through this
 * store. A missing or wrong seal while unattended access is enabled or a verifier is present fails
 * closed (unattended access off, verifier dropped; the lists are kept) and is reported.
 */
import { existsSync, readFileSync, renameSync } from 'node:fs'
import path from 'node:path'
import { writeFileAtomicSync } from '@core/atomic-file'
import { applyPatch, effectiveServerUrl, loadConfig, toPublic, withUnattended, type AppConfig } from '@shared/config'
import type { Sealer } from '../seal'
import { CONFIG_FILE } from '@shared/constants'
import { createEmitter } from '@shared/emitter'
import type { ConfigStore, Logger, RuntimeEnv } from '../types'

export interface ConfigStoreOptions {
  env: Pick<RuntimeEnv, 'userDataDir' | 'hostname' | 'serverUrlOverride' | 'buildDefaultServer'>
  log: Logger
  /** Without a sealer (unit tests of other modules) nothing is sealed or checked. */
  sealer?: Sealer | undefined
}

export const CONFIG_SEAL_FILE = 'config.seal'
const SEAL_LABEL = 'config.security'

export interface ConfigStoreHandle extends ConfigStore {
  /** A7: the security settings on disk did not carry a valid seal and unattended access was switched off at start. */
  readonly securityReset: boolean
}

export function createConfigStore(options: ConfigStoreOptions): ConfigStoreHandle {
  const { env, log, sealer } = options
  const file = path.join(env.userDataDir, CONFIG_FILE)
  const sealFile = path.join(env.userDataDir, CONFIG_SEAL_FILE)
  const emitter = createEmitter<{ changed: [next: AppConfig, prev: AppConfig] }>()
  const firstRun = !existsSync(file)

  const save = (config: AppConfig): void => {
    try {
      writeFileAtomicSync(file, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
      if (sealer) writeFileAtomicSync(sealFile, `${JSON.stringify({ v: 1, security: sealer.mac(SEAL_LABEL, config.security) })}\n`, { mode: 0o600 })
    } catch (error) {
      log.error('config: write failed', { error: error instanceof Error ? error.message : String(error) })
    }
  }

  let raw: unknown = undefined
  let unparsable = false
  if (!firstRun) {
    try {
      raw = JSON.parse(readFileSync(file, 'utf8')) as unknown
    } catch {
      unparsable = true
      raw = null
    }
  }
  const loaded = loadConfig(raw, { deviceName: env.hostname })
  if (!firstRun && (unparsable || loaded.status === 'invalid')) {
    const copy = path.join(env.userDataDir, `config.invalid-${Date.now()}.json`)
    try {
      renameSync(file, copy)
      log.warn('config: invalid file kept as a copy', { issues: loaded.issues })
    } catch {
      /* the repaired config is saved below either way */
    }
  }
  let current = loaded.config
  let securityReset = false
  let sealValid = true
  if (sealer) {
    let stored: unknown = null
    try {
      stored = (JSON.parse(readFileSync(sealFile, 'utf8')) as { security?: unknown }).security
    } catch {
      stored = null
    }
    sealValid = sealer.verify(SEAL_LABEL, current.security, stored)
    if (!sealValid && !firstRun) log.warn('config: the seal of the security settings is missing or does not match')
    if (!sealValid && (current.security.allowUnattended || current.security.unattended !== null)) {
      // Fail closed: nobody gets in with a password this app did not store itself.
      securityReset = true
      current = withUnattended(current, null)
      log.warn('config: the security settings on disk are not sealed by this app; unattended access was switched off and its password removed')
    }
  }
  if (loaded.status !== 'ok' || !sealValid) save(current)

  const replace = (next: AppConfig): void => {
    const prev = current
    current = next
    save(next)
    emitter.emit('changed', next, prev)
  }

  return {
    on: emitter.on,
    once: emitter.once,
    off: emitter.off,
    firstRun,
    get securityReset() {
      return securityReset
    },
    get: () => current,
    getPublic: () => toPublic(current),
    update(patch) {
      const result = applyPatch(current, patch)
      if (result.ok) replace(result.config)
      return result
    },
    setUnattended(credentials) {
      // A password set (or removed) by the user ends the warning of a failed seal.
      securityReset = false
      replace(withUnattended(current, credentials))
      return current
    },
    server: () => effectiveServerUrl(current, { override: env.serverUrlOverride, buildDefault: env.buildDefaultServer })
  }
}
