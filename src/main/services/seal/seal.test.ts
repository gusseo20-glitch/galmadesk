/**
 * CONTRACT-CHANGELOG A7: what decides who may connect is sealed on disk, and anything that this app
 * did not seal fails closed at start. Also: saved passwords (viewer side) and the password IPC.
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { generateIdentity } from '@core/identity'
import { clientProof, clientStart, clientVerify, serverChallenge, serverVerify, SUITE_NAME } from '@core/password-auth'
import { unattendedOffered } from '@shared/config'
import { CONFIG_FILE, PEERS_FILE } from '@shared/constants'
import { passwordLength, setUnattendedPassword } from '../../ipc/session'
import { CONFIG_SEAL_FILE, createConfigStore } from '../config'
import { createLogger } from '../logger'
import { PASSWORDS_DIR, createPeerStore } from '../peers'
import { SEAL_KEY_NAME, canonicalJson, createSealer, loadSealer } from './index'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const tempDir = (): string => {
  const dir = mkdtempSync(path.join(tmpdir(), 'galmadesk-seal-test-'))
  dirs.push(dir)
  return dir
}
const log = createLogger({ dir: null, stderr: false })
const SERVER = 'test.example:1'
const CREDENTIALS = { salt: 'AAAAAAAAAAAAAAAAAAAAAA', verifier: 'B'.repeat(512), kdf: { N: 2 ** 15, r: 8 as const, p: 1 }, changedAt: 5 }

async function stores(dir: string) {
  const sealer = await loadSealer({ userDataDir: dir, log })
  const config = createConfigStore({ env: { userDataDir: dir, hostname: 'pc', serverUrlOverride: null, buildDefaultServer: '' }, log, sealer })
  const peers = createPeerStore({ userDataDir: dir, log, writeDelayMs: 0, sealer })
  return { sealer, config, peers }
}
const editJson = (file: string, edit: (value: any) => void): void => {
  const value: unknown = JSON.parse(readFileSync(file, 'utf8'))
  edit(value)
  writeFileSync(file, JSON.stringify(value))
}

describe('sealer', () => {
  it('gives the same MAC for equal values whatever the key order, and a different one for any change, label or key', () => {
    const sealer = createSealer(new Uint8Array(32).fill(1), false)
    const mac = sealer.mac('a', { x: 1, y: [1, { b: 2, a: null }] })
    expect(mac).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(sealer.mac('a', { y: [1, { a: null, b: 2 }], x: 1 })).toBe(mac)
    expect(sealer.verify('a', { x: 1, y: [1, { b: 2, a: null }] }, mac)).toBe(true)
    expect(sealer.verify('a', { x: 2, y: [1, { b: 2, a: null }] }, mac)).toBe(false)
    expect(sealer.verify('b', { x: 1, y: [1, { b: 2, a: null }] }, mac)).toBe(false)
    expect(createSealer(new Uint8Array(32).fill(2), false).verify('a', { x: 1, y: [1, { b: 2, a: null }] }, mac)).toBe(false)
    for (const bad of [undefined, null, 5, '', 'short', `${mac}A`, '*'.repeat(43)]) expect(sealer.verify('a', { x: 1 }, bad)).toBe(false)
    expect(canonicalJson({ b: undefined, a: 'é"' })).toBe('{"a":"é\\""}')
  })

  it('keeps its key between starts and makes a new one when the key is gone or unreadable', async () => {
    const dir = tempDir()
    const first = await loadSealer({ userDataDir: dir, log })
    expect(first.fresh).toBe(true)
    const mac = first.mac('x', 1)
    const second = await loadSealer({ userDataDir: dir, log })
    expect(second.fresh).toBe(false)
    expect(second.verify('x', 1, mac)).toBe(true)
    writeFileSync(path.join(dir, `${SEAL_KEY_NAME}.json`), '{not json')
    const third = await loadSealer({ userDataDir: dir, log })
    expect(third.fresh).toBe(true)
    expect(third.verify('x', 1, mac)).toBe(false)
  })
})

describe('sealed security settings (config.json + config.seal)', () => {
  it('a password set through the app survives a restart', async () => {
    const dir = tempDir()
    const first = await stores(dir)
    expect(first.config.securityReset).toBe(false)
    expect(existsSync(path.join(dir, CONFIG_SEAL_FILE))).toBe(true)
    first.config.setUnattended(CREDENTIALS)
    first.config.update({ security: { allowUnattended: true } })
    expect(unattendedOffered(first.config.get())).toBe(true)
    const second = await stores(dir)
    expect(second.config.securityReset).toBe(false)
    expect(second.config.get().security.unattended).toEqual(CREDENTIALS)
    expect(unattendedOffered(second.config.get())).toBe(true)
  })

  it('a verifier written into config.json from outside is dropped at start and unattended access is off', async () => {
    const dir = tempDir()
    const first = await stores(dir)
    first.config.update({ security: { blocklist: ['123456789'] } })
    editJson(path.join(dir, CONFIG_FILE), (config) => {
      config.security.allowUnattended = true
      config.security.unattended = CREDENTIALS
    })
    const second = await stores(dir)
    expect(second.config.securityReset).toBe(true)
    expect(second.config.get().security).toMatchObject({ allowUnattended: false, unattended: null, blocklist: ['123456789'] })
    expect(unattendedOffered(second.config.get())).toBe(false)
    // the repaired state is what is on disk now, sealed; the next start has nothing to report
    const third = await stores(dir)
    expect(third.config.securityReset).toBe(false)
    expect(third.config.get().security.unattended).toBeNull()
    // setting a password again clears the notice in the same run
    second.config.setUnattended(CREDENTIALS)
    expect(second.config.securityReset).toBe(false)
  })

  it('fails closed as well when the verifier is replaced, the seal file is deleted, or the key is gone', async () => {
    for (const attack of ['replace', 'no-seal', 'no-key', 'copied-seal'] as const) {
      const dir = tempDir()
      const first = await stores(dir)
      first.config.setUnattended(CREDENTIALS)
      first.config.update({ security: { allowUnattended: true } })
      if (attack === 'replace') editJson(path.join(dir, CONFIG_FILE), (config) => void (config.security.unattended.verifier = 'C'.repeat(512)))
      if (attack === 'no-seal') rmSync(path.join(dir, CONFIG_SEAL_FILE))
      if (attack === 'no-key') rmSync(path.join(dir, `${SEAL_KEY_NAME}.json`))
      if (attack === 'copied-seal') {
        // a seal made on another installation (another key) for the same content
        const other = createSealer(new Uint8Array(32).fill(9), false)
        writeFileSync(path.join(dir, CONFIG_SEAL_FILE), JSON.stringify({ v: 1, security: other.mac('config.security', first.config.get().security) }))
      }
      const second = await stores(dir)
      expect([attack, second.config.securityReset, unattendedOffered(second.config.get()), second.config.get().security.unattended]).toEqual([attack, true, false, null])
    }
  })

  it('without a password, an unsealed file is simply sealed (first start after an update, edited lists)', async () => {
    const dir = tempDir()
    const first = await stores(dir)
    rmSync(path.join(dir, CONFIG_SEAL_FILE))
    editJson(path.join(dir, CONFIG_FILE), (config) => void (config.security.blocklist = ['123456789']))
    const second = await stores(dir)
    expect(second.config.securityReset).toBe(false)
    expect(second.config.get().security.blocklist).toEqual(['123456789'])
    expect(existsSync(path.join(dir, CONFIG_SEAL_FILE))).toBe(true)
    void first
  })
})

describe('sealed trust data (peers.json)', () => {
  const hostKey = generateIdentity().publicKey
  const PERMISSIONS = { control: true, clipboard: true, files: false }

  it('pins and remembered permissions made by the app survive a restart', async () => {
    const dir = tempDir()
    const first = await stores(dir)
    first.peers.setPin(SERVER, '111111111', hostKey)
    first.peers.setRememberedPermissions(SERVER, '111111111', PERMISSIONS)
    first.peers.update(SERVER, '111111111', { alias: 'Salón' })
    const second = await stores(dir)
    expect(second.peers.pinsReset).toBe(false)
    expect(second.peers.checkPin(SERVER, '111111111', hostKey)).toBe('known')
    expect(second.peers.get(SERVER, '111111111')).toMatchObject({ alias: 'Salón', rememberedPermissions: PERMISSIONS })
  })

  it('a pin or a remembered permission written from outside is not trusted: everything bound to keys is dropped, the rest stays', async () => {
    const attacker = generateIdentity().publicKey
    for (const attack of ['swap-pin', 'add-permissions', 'add-device', 'no-seal'] as const) {
      const dir = tempDir()
      const first = await stores(dir)
      first.peers.setPin(SERVER, '111111111', hostKey)
      first.peers.update(SERVER, '111111111', { alias: 'Salón' })
      await first.peers.savePassword(SERVER, '111111111', 'a saved password')
      editJson(path.join(dir, PEERS_FILE), (file) => {
        const entry = file.servers[SERVER]
        if (attack === 'swap-pin') entry.peers[0].pin.pub = Buffer.from(attacker).toString('base64url')
        if (attack === 'add-permissions') entry.peers[0].rememberedPermissions = PERMISSIONS
        if (attack === 'add-device') entry.peers.push({ ...entry.peers[0], id: '999999999', pin: { pub: Buffer.from(attacker).toString('base64url'), since: 1 }, rememberedPermissions: PERMISSIONS })
        if (attack === 'no-seal') delete file.seal
      })
      const second = await stores(dir)
      expect([attack, second.peers.pinsReset]).toEqual([attack, true])
      expect(second.peers.checkPin(SERVER, '111111111', hostKey)).toBe('new')
      expect(second.peers.checkPin(SERVER, '111111111', attacker)).toBe('new')
      expect(second.peers.checkPin(SERVER, '999999999', attacker)).toBe('new')
      expect(second.peers.list(SERVER).every((peer) => peer.pin === null && peer.rememberedPermissions === null && !peer.hasSavedPassword)).toBe(true)
      expect(second.peers.get(SERVER, '111111111')?.alias).toBe('Salón')
      expect(await second.peers.readPassword(SERVER, '111111111')).toBeNull()
      expect(readdirSync(path.join(dir, PASSWORDS_DIR))).toEqual([])
      // sealed again in its reduced form
      expect((await stores(dir)).peers.pinsReset).toBe(false)
    }
  })

  it('changes that carry no trust (alias, favourite, history) do not need the seal', async () => {
    const dir = tempDir()
    const first = await stores(dir)
    first.peers.setPin(SERVER, '111111111', hostKey)
    editJson(path.join(dir, PEERS_FILE), (file) => void (file.servers[SERVER].peers[0].alias = 'edited by hand'))
    const second = await stores(dir)
    expect(second.peers.pinsReset).toBe(false)
    expect(second.peers.checkPin(SERVER, '111111111', hostKey)).toBe('known')
  })
})

describe('saved passwords (viewer side)', () => {
  const hostKey = generateIdentity().publicKey
  const otherKey = generateIdentity().publicKey

  it('are stored outside peers.json, need a pinned key and come back after a restart', async () => {
    const dir = tempDir()
    const { peers } = await stores(dir)
    await expect(peers.savePassword(SERVER, '111111111', 'secret words here')).rejects.toThrow(/pinned/)
    peers.setPin(SERVER, '111111111', hostKey)
    await peers.savePassword(SERVER, '111111111', 'secret words here')
    expect(peers.get(SERVER, '111111111')?.hasSavedPassword).toBe(true)
    expect(readFileSync(path.join(dir, PEERS_FILE), 'utf8')).not.toContain('secret words here')
    expect(readdirSync(path.join(dir, PASSWORDS_DIR))).toHaveLength(1)
    const again = (await stores(dir)).peers
    expect(again.get(SERVER, '111111111')?.hasSavedPassword).toBe(true)
    expect(await again.readPassword(SERVER, '111111111')).toBe('secret words here')
    // per server: the same id elsewhere has nothing
    expect(await again.readPassword('other.example:1', '111111111')).toBeNull()
  })

  it('go away with the pin: replaced key, forgotten key, removed device, explicit delete', async () => {
    for (const how of ['replace', 'forget', 'remove', 'delete'] as const) {
      const dir = tempDir()
      const { peers } = await stores(dir)
      peers.setPin(SERVER, '111111111', hostKey)
      await peers.savePassword(SERVER, '111111111', 'secret words here')
      if (how === 'replace') peers.setPin(SERVER, '111111111', otherKey)
      if (how === 'forget') peers.forgetPin(SERVER, '111111111')
      if (how === 'remove') peers.remove(SERVER, '111111111')
      if (how === 'delete') peers.deletePassword(SERVER, '111111111')
      expect([how, peers.get(SERVER, '111111111')?.hasSavedPassword ?? false]).toEqual([how, false])
      expect(await peers.readPassword(SERVER, '111111111')).toBeNull()
      expect(readdirSync(path.join(dir, PASSWORDS_DIR))).toEqual([])
    }
  })

  it('a secret saved for another key is never handed out', async () => {
    const dir = tempDir()
    const { peers } = await stores(dir)
    peers.setPin(SERVER, '111111111', hostKey)
    await peers.savePassword(SERVER, '111111111', 'secret words here')
    const [file] = readdirSync(path.join(dir, PASSWORDS_DIR))
    const kept = readFileSync(path.join(dir, PASSWORDS_DIR, file!))
    peers.setPin(SERVER, '111111111', otherKey)
    await peers.savePassword(SERVER, '111111111', 'for the new key')
    // someone puts the old file back
    writeFileSync(path.join(dir, PASSWORDS_DIR, file!), kept)
    expect(await peers.readPassword(SERVER, '111111111')).toBeNull()
    expect(peers.get(SERVER, '111111111')?.hasSavedPassword).toBe(false)
  })
})

describe('security:setUnattendedPassword', () => {
  it('refuses short passwords, stores only a verifier that the real exchange accepts, and null removes it', async () => {
    const dir = tempDir()
    const { config } = await stores(dir)
    expect(await setUnattendedPassword({ config }, 'too short')).toEqual({ ok: false, error: 'too-short' })
    expect(await setUnattendedPassword({ config }, '１２３４５６７８９')).toEqual({ ok: false, error: 'too-short' })
    expect(config.get().security.unattended).toBeNull()

    const password = 'correct horse battery'
    const result = await setUnattendedPassword({ config }, password, () => 1234)
    // the switch is a separate setting (`config:update`); setting a password does not flip it
    expect(result).toMatchObject({ ok: true, config: { security: { allowUnattended: false, unattended: { changedAt: 1234 } } } })
    config.update({ security: { allowUnattended: true } })
    // the renderer never sees the verifier
    expect(JSON.stringify(result)).not.toContain('verifier')
    const stored = config.get().security.unattended
    expect(stored).toMatchObject({ changedAt: 1234 })
    expect(readFileSync(path.join(dir, CONFIG_FILE), 'utf8')).not.toContain(password)

    // the verifier works with the real protocol, and only for that password
    const run = async (attempt: string): Promise<boolean> => {
      const context = new Uint8Array(32).fill(4)
      const start = clientStart()
      const challenge = serverChallenge({ v: 1, suite: SUITE_NAME, kdf: stored!.kdf, salt: stored!.salt, verifier: stored!.verifier }, start.message, context)
      const proof = await clientProof(start.state, attempt, challenge.message, context)
      const verdict = serverVerify(challenge.state, proof.message)
      return verdict.ok && clientVerify(proof.state, verdict.message).ok
    }
    expect(await run(password)).toBe(true)
    expect(await run('correct horse batterx')).toBe(false)

    expect(await setUnattendedPassword({ config }, null)).toMatchObject({ ok: true, config: { security: { allowUnattended: false, unattended: null } } })
    expect(config.get().security.unattended).toBeNull()
  }, 30_000)

  it('counts characters, not UTF-16 units', () => {
    expect(passwordLength('👩‍💻👩‍💻')).toBe(6)
    expect(passwordLength('ｱｲｳ')).toBe(3)
  })
})
