import { describe, expect, it } from 'vitest'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { b64u, fromB64u } from '@core/encoding'
import { commitNonce, newNonce, newSessionId, shortAuthString, transcriptHash } from '@core/handshake'
import { generateIdentity, sign } from '@core/identity'
import { SCRYPT_LIMITS, SUITE_NAME } from '@core/password-auth'
import * as C from './constants'
import {
  AcceptSchema,
  ClientToServerSchema,
  HOST_PEER_MESSAGES,
  HostControlMessageSchema,
  InputMessageSchema,
  PeerMessageSchema,
  SasSchema,
  ServerToClientSchema,
  VIEWER_PEER_MESSAGES,
  ViewerControlMessageSchema,
  b64uSchema,
  createClipboardAssembler,
  fileChannelLabel,
  formatAuthModes,
  formatDeviceId,
  groupDeviceIdInput,
  isCanonicalB64u,
  isDeviceId,
  nextTransferId,
  normalizeServerUrl,
  parseAuthModes,
  parseDeviceId,
  parseFileChannelLabel,
  parseJson,
  sameKeyboardLayout,
  serverNameFromUrl,
  splitClipboardText,
  transferIdOwner,
  utf8ByteLength,
  type PeerMessage
} from './protocol'

const pub = (): string => b64u(randomBytes(32))
const sig = (): string => b64u(randomBytes(64))
const sid = (): string => b64u(randomBytes(16))

describe('constants stay in step with src/core', () => {
  it('SRP suite name and scrypt bounds', () => {
    expect(C.SRP_SUITE_NAME).toBe(SUITE_NAME)
    expect([C.SCRYPT_MIN_N, C.SCRYPT_MAX_N, C.SCRYPT_R, C.SCRYPT_MIN_P, C.SCRYPT_MAX_P]).toEqual([
      SCRYPT_LIMITS.minN,
      SCRYPT_LIMITS.maxN,
      SCRYPT_LIMITS.r,
      SCRYPT_LIMITS.minP,
      SCRYPT_LIMITS.maxP
    ])
  })

  it('the security code produced by core matches SasSchema', () => {
    const viewer = generateIdentity()
    const host = generateIdentity()
    const th = transcriptHash({
      sessionId: newSessionId(),
      viewerId: '123456789',
      hostId: '987654321',
      viewerPub: viewer.publicKey,
      hostPub: host.publicKey,
      viewerNonce: newNonce(),
      hostNonce: newNonce(),
      authModes: 'interactive,password'
    })
    expect(SasSchema.safeParse(shortAuthString(th)).success).toBe(true)
  })
})

describe('base64url fields', () => {
  it('accepts exactly what the strict core decoder accepts', () => {
    for (const bytes of [16, 32, 64, 384]) {
      const text = b64u(randomBytes(bytes))
      expect(isCanonicalB64u(text)).toBe(true)
      expect(b64uSchema(bytes).safeParse(text).success).toBe(true)
      expect(fromB64u(text, bytes)).toHaveLength(bytes)
    }
  })

  it('rejects padding, the standard alphabet, wrong lengths and non-canonical trailing bits', () => {
    const good = b64u(Buffer.alloc(32, 7))
    const schema = b64uSchema(32)
    expect(schema.safeParse(good + '=').success).toBe(false)
    expect(schema.safeParse(good.slice(0, -1)).success).toBe(false)
    expect(schema.safeParse(good.slice(0, -1) + '+').success).toBe(false)
    expect(schema.safeParse(good + 'A').success).toBe(false)
    // 43 characters whose last one carries non-zero padding bits: decodes leniently, but is not canonical
    const sloppy = good.slice(0, -1) + 'B'
    expect(() => fromB64u(sloppy, 32)).toThrow()
    expect(schema.safeParse(sloppy).success).toBe(false)
    expect(isCanonicalB64u('A')).toBe(false) // length 1 (mod 4) never happens
    expect(isCanonicalB64u('')).toBe(true)
  })

  it('variable-length fields are bounded in bytes', () => {
    const salt = b64uSchema(8, 64)
    expect(salt.safeParse(b64u(randomBytes(16))).success).toBe(true)
    expect(salt.safeParse(b64u(randomBytes(7))).success).toBe(false)
    expect(salt.safeParse(b64u(randomBytes(65))).success).toBe(false)
  })
})

describe('device ids', () => {
  it('validates, parses and formats', () => {
    expect(isDeviceId('123456789')).toBe(true)
    expect(isDeviceId('023456789')).toBe(false)
    expect(isDeviceId('12345678')).toBe(false)
    expect(isDeviceId(123456789)).toBe(false)
    expect(isDeviceId('123456789\n')).toBe(false)
    expect(parseDeviceId(' 123 456 789 ')).toBe('123456789')
    expect(parseDeviceId('123-456-789')).toBe('123456789')
    expect(parseDeviceId('123.456.789')).toBe('123456789')
    expect(parseDeviceId('123 456 78')).toBeNull()
    expect(parseDeviceId('abc')).toBeNull()
    expect(formatDeviceId('123456789')).toBe('123 456 789')
    expect(formatDeviceId('12345')).toBe('12345')
  })

  it('groups digits while typing', () => {
    expect(groupDeviceIdInput('')).toBe('')
    expect(groupDeviceIdInput('123')).toBe('123')
    expect(groupDeviceIdInput('1234')).toBe('123 4')
    expect(groupDeviceIdInput('123-456-7')).toBe('123 456 7')
    expect(groupDeviceIdInput('12345678901234')).toBe('123 456 789')
    expect(groupDeviceIdInput('id: 482 913 057')).toBe('482 913 057')
  })
})

describe('auth modes', () => {
  it('round-trips the transcript string', () => {
    expect(formatAuthModes({ interactive: true, password: true })).toBe('interactive,password')
    expect(formatAuthModes({ interactive: true, password: false })).toBe('interactive')
    expect(formatAuthModes({ interactive: false, password: true })).toBe('password')
    expect(formatAuthModes({ interactive: false, password: false })).toBeNull()
    for (const modes of ['interactive', 'password', 'interactive,password'] as const) {
      expect(formatAuthModes(parseAuthModes(modes))).toBe(modes)
    }
  })
})

describe('server URLs', () => {
  it('derives the signed server name from the dialled URL', () => {
    expect(serverNameFromUrl('wss://Signal.Example.org/ws')).toBe('signal.example.org')
    expect(serverNameFromUrl('wss://signal.example.org:443/ws')).toBe('signal.example.org')
    expect(serverNameFromUrl('ws://192.168.1.20:42562/ws')).toBe('192.168.1.20:42562')
    expect(serverNameFromUrl('ws://[::1]:42562/ws')).toBe('[::1]:42562')
    expect(serverNameFromUrl('https://signal.example.org')).toBeNull()
    expect(serverNameFromUrl('signal.example.org')).toBeNull()
    expect(serverNameFromUrl('')).toBeNull()
  })

  it('normalises what a user types', () => {
    expect(normalizeServerUrl('wss://signal.example.org')).toBe('wss://signal.example.org/ws')
    expect(normalizeServerUrl(' ws://10.0.0.5:42562/ ')).toBe('ws://10.0.0.5:42562/ws')
    expect(normalizeServerUrl('wss://example.org/galma/ws?x=1#y')).toBe('wss://example.org/galma/ws')
    expect(normalizeServerUrl('wss://user:pw@example.org')).toBeNull()
    expect(normalizeServerUrl('http://example.org')).toBeNull()
    expect(normalizeServerUrl('ws://')).toBeNull()
  })
})

describe('signaling messages', () => {
  it('parses a registration built with the core primitives', () => {
    const id = generateIdentity()
    const nonce = randomBytes(32)
    const serverName = serverNameFromUrl('ws://127.0.0.1:42562/ws')!
    const hello = ServerToClientSchema.parse({ t: 'hello', v: 1, serverNonce: b64u(nonce), serverVersion: '0.1.0' })
    expect(hello.t).toBe('hello')
    const register = {
      t: 'register',
      v: C.PROTOCOL_VERSION,
      pub: b64u(id.publicKey),
      serverName,
      sig: b64u(sign(id.privateKey, Buffer.from('placeholder'))),
      appVersion: '0.1.0',
      platform: 'linux'
    }
    expect(ClientToServerSchema.safeParse(register).success).toBe(true)
    expect(ClientToServerSchema.safeParse({ ...register, extra: 1 }).success).toBe(false)
    expect(ClientToServerSchema.safeParse({ ...register, platform: 'beos' }).success).toBe(false)
    expect(ClientToServerSchema.safeParse({ ...register, serverName: 'Signal.Example' }).success).toBe(false)
  })

  it('relay envelopes are strict, their payload is opaque but must carry a type', () => {
    const relay = { t: 'relay', to: '123456789', sid: sid(), msg: { t: 'future-message', anything: [1, 2, 3] } }
    const parsed = ClientToServerSchema.parse(relay)
    expect(parsed).toEqual(relay) // unknown payload keys survive
    expect(ClientToServerSchema.safeParse({ ...relay, from: '999999999' }).success).toBe(false)
    expect(ClientToServerSchema.safeParse({ ...relay, msg: {} }).success).toBe(false)
    expect(ClientToServerSchema.safeParse({ ...relay, sid: 'short' }).success).toBe(false)
    const delivered = { t: 'relay', from: '987654321', fromPub: pub(), sid: relay.sid, msg: relay.msg }
    expect(ServerToClientSchema.safeParse(delivered).success).toBe(true)
    expect(ServerToClientSchema.safeParse({ t: 'relay-error', sid: relay.sid, code: 'offline' }).success).toBe(true)
    expect(ServerToClientSchema.safeParse({ t: 'relay-error', sid: relay.sid, code: 'not-found' }).success).toBe(false)
  })

  it('bounds presence subscriptions and ICE server lists', () => {
    const ids = Array.from({ length: C.PRESENCE_MAX_SUBSCRIPTIONS }, (_, i) => String(100000000 + i))
    expect(ClientToServerSchema.safeParse({ t: 'presence-sub', ids }).success).toBe(true)
    expect(ClientToServerSchema.safeParse({ t: 'presence-sub', ids: [...ids, '999999999'] }).success).toBe(false)
    const registered = {
      t: 'registered',
      id: '123456789',
      iceServers: [{ urls: ['stun:turn.example.org:3478'] }, { urls: ['turn:turn.example.org:3478?transport=udp'], username: '1767000000:123456789', credential: 'abc=' }],
      iceTtlSec: 3600
    }
    expect(ServerToClientSchema.safeParse(registered).success).toBe(true)
    expect(ServerToClientSchema.safeParse({ ...registered, iceServers: [{ urls: ['http://x'] }] }).success).toBe(false)
    expect(ServerToClientSchema.safeParse({ ...registered, iceServers: [{ urls: [] }] }).success).toBe(false)
    expect(ServerToClientSchema.safeParse({ ...registered, iceServers: [{ urls: ['stun:a'], username: undefined }] }).success).toBe(false)
  })
})

describe('peer handshake messages', () => {
  const request = (): PeerMessage => ({
    t: 'connect-request',
    v: 1,
    viewerId: '123456789',
    hostId: '987654321',
    viewerPub: pub(),
    commitV: b64u(commitNonce(newNonce())),
    want: 'interactive',
    viewerName: 'Portátil de Ana',
    platform: 'linux',
    appVersion: '0.1.0'
  })

  it('accepts every message of a complete handshake', () => {
    const messages: PeerMessage[] = [
      request(),
      { t: 'connect-ack', hostPub: pub(), nonceH: b64u(newNonce()), authModes: 'interactive,password', hostName: 'PC', platform: 'win32', appVersion: '0.1.0' },
      { t: 'connect-open', nonceV: b64u(newNonce()), sigV: sig() },
      { t: 'connect-auth', sigH: sig(), timeoutSec: 60, dialog: true },
      { t: 'auth-start', A: b64u(randomBytes(384)) },
      { t: 'auth-challenge', salt: b64u(randomBytes(16)), kdf: { N: 65536, r: 8, p: 1 }, B: b64u(randomBytes(384)) },
      { t: 'auth-proof', M1: b64u(randomBytes(32)) },
      { t: 'auth-failed', attemptsLeft: 2, retryAfterSec: 0 },
      { t: 'accept', mode: 'interactive', permissions: { control: true, clipboard: false, files: false } },
      { t: 'accept', mode: 'password', permissions: { control: true, clipboard: true, files: true }, M2: b64u(randomBytes(32)) },
      { t: 'reject', reason: 'busy' },
      { t: 'sdp', type: 'offer', seq: 1, sdp: 'v=0\r\n', sig: sig() },
      { t: 'sdp', type: 'answer', seq: 1, sdp: 'v=0\r\n', sig: sig(), mac: b64u(randomBytes(32)) },
      { t: 'ice', candidate: { candidate: 'candidate:1 1 udp 2122260223 192.0.2.2 54115 typ host', sdpMid: '0', sdpMLineIndex: 0, usernameFragment: 'abcd' } },
      { t: 'ice', candidate: null },
      { t: 'end', reason: 'hangup' }
    ]
    for (const message of messages) {
      const result = PeerMessageSchema.safeParse(message)
      expect(result.success, `${message.t}: ${JSON.stringify(result.error?.issues)}`).toBe(true)
    }
    // every type is assigned to at least one sending role
    const types = new Set(messages.map((m) => m.t))
    for (const type of types) expect(VIEWER_PEER_MESSAGES.includes(type) || HOST_PEER_MESSAGES.includes(type)).toBe(true)
    expect(new Set([...VIEWER_PEER_MESSAGES, ...HOST_PEER_MESSAGES])).toEqual(types)
  })

  it('accept: M2 is present exactly in password mode', () => {
    const permissions = { control: false, clipboard: false, files: false }
    expect(AcceptSchema.safeParse({ t: 'accept', mode: 'interactive', permissions, M2: b64u(randomBytes(32)) }).success).toBe(false)
    expect(AcceptSchema.safeParse({ t: 'accept', mode: 'password', permissions }).success).toBe(false)
    expect(PeerMessageSchema.safeParse({ t: 'accept', mode: 'password', permissions }).success).toBe(false)
    expect(AcceptSchema.safeParse({ t: 'accept', mode: 'interactive', permissions: { ...permissions, audio: true } }).success).toBe(false)
  })

  it('rejects unknown keys, unknown types, control characters in names and out-of-range values', () => {
    const base = request()
    expect(PeerMessageSchema.safeParse({ ...base, nonceV: b64u(newNonce()) }).success).toBe(false)
    expect(PeerMessageSchema.safeParse({ ...base, t: 'connect' }).success).toBe(false)
    expect(PeerMessageSchema.safeParse({ ...base, viewerName: 'a\nb' }).success).toBe(false)
    expect(PeerMessageSchema.safeParse({ ...base, viewerName: 'x'.repeat(65) }).success).toBe(false)
    expect(PeerMessageSchema.safeParse({ ...base, viewerId: '012345678' }).success).toBe(false)
    expect(PeerMessageSchema.safeParse({ ...base, want: 'interactive,password' }).success).toBe(false)
    expect(PeerMessageSchema.safeParse({ t: 'connect-auth', sigH: sig(), timeoutSec: 0, dialog: false }).success).toBe(false)
    expect(PeerMessageSchema.safeParse({ t: 'auth-challenge', salt: b64u(randomBytes(16)), kdf: { N: 2 ** 20, r: 8, p: 1 }, B: b64u(randomBytes(384)) }).success).toBe(false)
    expect(PeerMessageSchema.safeParse({ t: 'auth-challenge', salt: b64u(randomBytes(16)), kdf: { N: 65537, r: 8, p: 1 }, B: b64u(randomBytes(384)) }).success).toBe(false)
    expect(PeerMessageSchema.safeParse({ t: 'auth-start', A: b64u(randomBytes(383)) }).success).toBe(false)
    expect(PeerMessageSchema.safeParse({ t: 'sdp', type: 'offer', seq: 0, sdp: 'v=0', sig: sig() }).success).toBe(false)
    expect(PeerMessageSchema.safeParse({ t: 'sdp', type: 'offer', seq: 1, sdp: 'x'.repeat(C.SDP_MAX_CHARS + 1), sig: sig() }).success).toBe(false)
    expect(PeerMessageSchema.safeParse({ t: 'sdp', type: 'pranswer', seq: 1, sdp: 'v=0', sig: sig() }).success).toBe(false)
    expect(PeerMessageSchema.safeParse({ t: 'end', reason: 'declined' }).success).toBe(false)
    expect(PeerMessageSchema.safeParse({ t: 'reject', reason: 'hangup' }).success).toBe(false)
  })

  it('an sdp message of the maximum length with the line structure of a real offer fits a relay frame', () => {
    const real = readFileSync(new URL('../../test/fixtures/sdp/electron45-offer.sdp', import.meta.url), 'utf8')
    expect(real.length).toBeLessThan(C.SDP_MAX_CHARS / 4) // a real Chromium 156 offer is far below the limit
    const sdp = real.repeat(Math.ceil(C.SDP_MAX_CHARS / real.length)).slice(0, C.SDP_MAX_CHARS)
    const relay = { t: 'relay', to: '123456789', sid: sid(), msg: { t: 'sdp', type: 'offer', seq: 1000000, sdp, sig: sig(), mac: b64u(randomBytes(32)) } }
    expect(PeerMessageSchema.safeParse(relay.msg).success).toBe(true)
    // JSON escaping of CR LF costs two bytes per line; senders still have to check the encoded size (see PROTOCOL.md 1.4)
    // clients leave headroom for the `from` and `fromPub` the server adds before forwarding
    expect(Buffer.byteLength(JSON.stringify(relay))).toBeLessThanOrEqual(C.SIGNALING_MAX_FRAME_BYTES - C.SIGNALING_RELAY_HEADROOM_BYTES)
    const added = Buffer.byteLength(JSON.stringify({ from: '123456789', fromPub: 'A'.repeat(43) }))
    expect(added).toBeLessThan(C.SIGNALING_RELAY_HEADROOM_BYTES)
  })
})

describe('control channel', () => {
  const display = { id: '2528732444', label: 'DELL U2720Q', primary: true, width: 3840, height: 2160, scaleFactor: 2 }
  const permissions = { control: true, clipboard: true, files: false }

  it('each side only accepts what the other side may send', () => {
    const hostHello = { t: 'hello', v: 1, platform: 'linux', displays: [display], current: display.id, permissions, keyboardLayout: { KeyA: 'a', KeyQ: 'q' }, capabilities: ['input', 'action:ctrl-alt-del'] }
    const viewerHello = { t: 'hello', v: 1, platform: 'darwin', keyboardLayout: null, capabilities: [] }
    expect(HostControlMessageSchema.safeParse(hostHello).success).toBe(true)
    expect(ViewerControlMessageSchema.safeParse(viewerHello).success).toBe(true)
    expect(ViewerControlMessageSchema.safeParse(hostHello).success).toBe(false)
    expect(HostControlMessageSchema.safeParse(viewerHello).success).toBe(false)

    const viewerOnly = [
      { t: 'select-display', id: display.id },
      { t: 'quality', preset: 'smooth', fps: 60 },
      { t: 'keyboard-mode', mode: 'text' },
      { t: 'action', name: 'ctrl-alt-del' },
      { t: 'ping', n: 7 },
      { t: 'fs-list', reqId: 1, path: null },
      { t: 'fs-get', reqId: 2, path: '/home/ana/informe.pdf' }
    ]
    for (const message of viewerOnly) {
      expect(ViewerControlMessageSchema.safeParse(message).success, message.t).toBe(true)
      expect(HostControlMessageSchema.safeParse(message).success, message.t).toBe(false)
    }
    const hostOnly = [
      { t: 'displays', list: [display], current: display.id },
      { t: 'permissions', permissions },
      { t: 'pong', n: 7 },
      { t: 'fs-list-result', reqId: 1, path: '/home/ana', parent: '/home', entries: [{ name: 'informe.pdf', kind: 'file', size: 1234, mtime: 1767000000000 }], seq: 0, last: true, truncated: false },
      { t: 'fs-error', reqId: 2, code: 'not-found' }
    ]
    for (const message of hostOnly) {
      expect(HostControlMessageSchema.safeParse(message).success, message.t).toBe(true)
      expect(ViewerControlMessageSchema.safeParse(message).success, message.t).toBe(false)
    }
    const both = [
      { t: 'chat', id: 'v1', text: 'hola', ts: 1767000000000 },
      { t: 'clipboard', id: 1, index: 0, count: 1, text: 'copiado' },
      { t: 'file-offer', id: 1, name: 'foto.png', size: 10 },
      { t: 'file-accept', id: 1 },
      { t: 'file-reject', id: 1, reason: 'not-permitted' },
      { t: 'file-done', id: 1, sha256: b64u(randomBytes(32)) },
      { t: 'file-result', id: 1, ok: true },
      { t: 'file-result', id: 1, ok: false, error: 'hash-mismatch' },
      { t: 'file-cancel', id: 1 },
      { t: 'bye', reason: 'hangup' }
    ]
    for (const message of both) {
      expect(HostControlMessageSchema.safeParse(message).success, message.t).toBe(true)
      expect(ViewerControlMessageSchema.safeParse(message).success, message.t).toBe(true)
    }
  })

  it('bounds text, lists and numbers', () => {
    expect(ViewerControlMessageSchema.safeParse({ t: 'chat', id: 'v1', text: 'x'.repeat(C.CHAT_MAX_CHARS + 1), ts: 1 }).success).toBe(false)
    expect(ViewerControlMessageSchema.safeParse({ t: 'chat', id: 'v1', text: '', ts: 1 }).success).toBe(false)
    expect(ViewerControlMessageSchema.safeParse({ t: 'quality', preset: 'auto', fps: 24 }).success).toBe(false)
    expect(ViewerControlMessageSchema.safeParse({ t: 'file-offer', id: 0, name: 'a', size: 1 }).success).toBe(false)
    expect(ViewerControlMessageSchema.safeParse({ t: 'file-offer', id: 1, name: 'a', size: C.FILE_MAX_BYTES + 1 }).success).toBe(false)
    expect(ViewerControlMessageSchema.safeParse({ t: 'file-offer', id: 1, name: 'n'.repeat(C.FILE_NAME_MAX + 1), size: 1 }).success).toBe(false)
    expect(ViewerControlMessageSchema.safeParse({ t: 'fs-get', reqId: 1, path: '' }).success).toBe(false)
    const entry = { name: 'f', kind: 'file', size: 1, mtime: 0 }
    const page = { t: 'fs-list-result', reqId: 1, path: '/', parent: null, entries: Array(C.FS_LIST_PAGE + 1).fill(entry), seq: 0, last: true, truncated: false }
    expect(HostControlMessageSchema.safeParse(page).success).toBe(false)
    const displays = Array.from({ length: C.MAX_DISPLAYS + 1 }, (_, i) => ({ ...display, id: String(i) }))
    expect(HostControlMessageSchema.safeParse({ t: 'displays', list: displays, current: '0' }).success).toBe(false)
    const layout = Object.fromEntries(Array.from({ length: C.KEYBOARD_LAYOUT_MAX_KEYS + 1 }, (_, i) => [`Key${i}`, 'a']))
    expect(ViewerControlMessageSchema.safeParse({ t: 'hello', v: 1, platform: 'linux', keyboardLayout: layout, capabilities: [] }).success).toBe(false)
  })

  it('a worst-case page of a directory listing fits a control frame', () => {
    // the longest JSON form of an accepted name: lone surrogates are escaped as six bytes each (control characters are refused, changelog A4)
    const entry = { name: '\ud800'.repeat(255), kind: 'file', size: Number.MAX_SAFE_INTEGER, mtime: Number.MAX_SAFE_INTEGER }
    const page = { t: 'fs-list-result', reqId: 0xffffffff, path: 'p'.repeat(C.FS_PATH_MAX), parent: 'p'.repeat(C.FS_PATH_MAX), entries: Array(C.FS_LIST_PAGE).fill(entry), seq: 49, last: false, truncated: false }
    expect(HostControlMessageSchema.safeParse(page).success).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(C.CONTROL_MAX_FRAME_BYTES)
  })

  it('compares keyboard layouts', () => {
    expect(sameKeyboardLayout({ KeyA: 'a', KeyQ: 'q' }, { KeyQ: 'q', KeyA: 'a' })).toBe(true)
    expect(sameKeyboardLayout({ KeyA: 'a', KeyQ: 'q' }, { KeyA: 'q', KeyQ: 'a' })).toBe(false)
    expect(sameKeyboardLayout({ KeyA: 'a' }, { KeyA: 'a', KeyQ: 'q' })).toBe(false)
    expect(sameKeyboardLayout(null, { KeyA: 'a' })).toBe(false)
    expect(sameKeyboardLayout({}, {})).toBe(false)
  })
})

describe('clipboard chunking', () => {
  it('round-trips text of any size up to the limit without splitting surrogate pairs', () => {
    const assembler = createClipboardAssembler()
    const texts = ['', 'hola', 'x'.repeat(C.CLIPBOARD_CHUNK_CHARS), 'y'.repeat(C.CLIPBOARD_CHUNK_CHARS - 1) + '😀' + 'z'.repeat(40_000), 'ñ'.repeat(500_000)]
    texts.forEach((text, id) => {
      const chunks = splitClipboardText(id, text)!
      expect(chunks).not.toBeNull()
      let out: string | null = null
      for (const chunk of chunks) {
        expect(HostControlMessageSchema.safeParse(chunk).success).toBe(true)
        expect(Buffer.byteLength(JSON.stringify(chunk))).toBeLessThan(C.CONTROL_MAX_FRAME_BYTES)
        expect(chunk.text.isWellFormed()).toBe(true)
        expect(out).toBeNull()
        out = assembler.push(chunk)
      }
      expect(out).toBe(text)
    })
  })

  it('refuses contents above the limit', () => {
    expect(splitClipboardText(1, 'a'.repeat(C.CLIPBOARD_MAX_BYTES))).not.toBeNull()
    expect(splitClipboardText(1, 'a'.repeat(C.CLIPBOARD_MAX_BYTES + 1))).toBeNull()
    expect(splitClipboardText(1, 'ñ'.repeat(C.CLIPBOARD_MAX_BYTES / 2 + 1))).toBeNull()
  })

  it('the assembler drops out-of-order, mixed and oversized sequences and recovers', () => {
    const assembler = createClipboardAssembler()
    const a = splitClipboardText(1, 'a'.repeat(40_000))!
    const b = splitClipboardText(2, 'b'.repeat(40_000))!
    expect(a).toHaveLength(3)
    expect(assembler.push(a[1]!)).toBeNull() // starts in the middle
    expect(assembler.push(a[0]!)).toBeNull()
    expect(assembler.push(b[1]!)).toBeNull() // another content interleaved: both are dropped
    expect(assembler.push(a[2]!)).toBeNull()
    expect(assembler.push(b[0]!)).toBeNull()
    expect(assembler.push(b[1]!)).toBeNull()
    expect(assembler.push(b[2]!)).toBe('b'.repeat(40_000))
    // a peer that lies about sizes cannot make us buffer more than the limit
    const chunk = { t: 'clipboard' as const, id: 9, count: 64, text: '€'.repeat(C.CLIPBOARD_CHUNK_CHARS) }
    for (let index = 0; index < 64; index++) expect(assembler.push({ ...chunk, index })).toBeNull()
    // …and a well-formed content right after it still comes through
    expect(assembler.push(splitClipboardText(3, 'ok')![0]!)).toBe('ok')
  })
})

describe('input channel', () => {
  it('accepts the six message kinds', () => {
    const messages = [
      { t: 'm', d: '1', x: 0, y: 1 },
      { t: 'b', d: '1', x: 0.5, y: 0.25, b: 0, down: true },
      { t: 'b', d: '1', x: 0.5, y: 0.25, b: 4, down: false },
      { t: 'w', d: '1', x: 0.5, y: 0.5, dx: 0, dy: -120 },
      { t: 'k', code: 'KeyA', down: true, mods: 0 },
      { t: 'k', code: 'ShiftLeft', down: true, repeat: true, mods: C.MOD.shift | C.MOD.numLock },
      { t: 'x', s: 'ñ€😀' },
      { t: 'r' }
    ]
    for (const message of messages) expect(InputMessageSchema.safeParse(message).success, JSON.stringify(message)).toBe(true)
  })

  it('rejects coordinates outside the frame, non-finite numbers, unknown buttons and stray fields', () => {
    const bad = [
      { t: 'm', d: '1', x: 1.0001, y: 0 },
      { t: 'm', d: '1', x: -0.1, y: 0 },
      { t: 'm', d: '1', x: Number.NaN, y: 0 },
      { t: 'm', d: '1', x: Number.POSITIVE_INFINITY, y: 0 },
      { t: 'm', x: 0.5, y: 0.5 },
      { t: 'b', d: '1', x: 0, y: 0, b: 5, down: true },
      { t: 'b', d: '1', x: 0, y: 0, b: 0, down: 1 },
      { t: 'w', d: '1', x: 0, y: 0, dx: 0, dy: C.WHEEL_MAX_DELTA + 1 },
      { t: 'k', code: 'Key A', down: true, mods: 0 },
      { t: 'k', code: 'KeyA', down: true, mods: 128 },
      { t: 'k', code: 'KeyA', down: true, mods: 0, key: 'a' },
      { t: 'x', s: '' },
      { t: 'x', s: 'x'.repeat(C.TEXT_INPUT_MAX_CHARS + 1) },
      { t: 'r', all: true },
      { t: 'z' }
    ]
    for (const message of bad) expect(InputMessageSchema.safeParse(message).success, JSON.stringify(message)).toBe(false)
  })
})

describe('file transfer helpers', () => {
  it('labels and ids', () => {
    expect(fileChannelLabel(7)).toBe('f:7')
    expect(parseFileChannelLabel('f:7')).toBe(7)
    expect(parseFileChannelLabel('f:07')).toBeNull()
    expect(parseFileChannelLabel('f:0')).toBeNull()
    expect(parseFileChannelLabel('f:-1')).toBeNull()
    expect(parseFileChannelLabel('f:99999999999')).toBeNull()
    expect(parseFileChannelLabel('control')).toBeNull()
    expect(parseFileChannelLabel(`f:${C.FILE_ID_MAX}`)).toBe(C.FILE_ID_MAX)
    expect(transferIdOwner(1)).toBe('viewer')
    expect(transferIdOwner(2)).toBe('host')
    expect([nextTransferId('viewer', 0), nextTransferId('viewer', 1), nextTransferId('host', 0), nextTransferId('host', 2)]).toEqual([1, 3, 2, 4])
  })
})

describe('small helpers', () => {
  it('utf8ByteLength agrees with Buffer.byteLength', () => {
    for (const text of ['', 'abc', 'ñandú', '€uro', '😀😀', 'a\ud83d', '\udc00b', 'mixed ñ € 😀 text']) {
      expect(utf8ByteLength(text), JSON.stringify(text)).toBe(Buffer.byteLength(text, 'utf8'))
    }
  })

  it('parseJson never throws', () => {
    expect(parseJson('{"a":1}')).toEqual({ a: 1 })
    expect(parseJson('{')).toBeUndefined()
  })
})

describe('names from the peer carry no invisible characters (changelog A4)', () => {
  const INVISIBLE = ['\u0000', '\u001f', '\u007f', '\u0085', '\u009f', '\u00ad', '\u200b', '\u200e', '\u202e', '\u2066', '\ufeff', '\u2028', '\u2029']
  const VISIBLE = ['Portátil de Ana', 'año nuevo.txt', '你好', 'a b.c-d_e (1)', '😀']

  it('file-offer.name', () => {
    const offer = (name: string): boolean => ViewerControlMessageSchema.safeParse({ t: 'file-offer', id: 1, name, size: 1 }).success
    for (const name of VISIBLE) expect(offer(name), name).toBe(true)
    for (const ch of INVISIBLE) expect(offer(`evil${ch}gnp.exe`), `U+${ch.codePointAt(0)?.toString(16)}`).toBe(false)
    expect(offer('x'.repeat(C.FILE_NAME_MAX))).toBe(true)
    expect(offer('x'.repeat(C.FILE_NAME_MAX + 1))).toBe(false)
    expect(offer('')).toBe(false)
  })

  it('fs-list-result entry names', () => {
    const page = (name: string): boolean =>
      HostControlMessageSchema.safeParse({ t: 'fs-list-result', reqId: 1, path: '/', parent: null, entries: [{ name, kind: 'file', size: 0, mtime: 0 }], seq: 0, last: true, truncated: false }).success
    for (const name of VISIBLE) expect(page(name), name).toBe(true)
    for (const ch of INVISIBLE) expect(page(`a${ch}b`), `U+${ch.codePointAt(0)?.toString(16)}`).toBe(false)
    expect(page('x'.repeat(255))).toBe(true)
    expect(page('x'.repeat(256))).toBe(false)
  })

  it('device names of the handshake', () => {
    const request = (viewerName: string): boolean =>
      PeerMessageSchema.safeParse({
        t: 'connect-request', v: 1, viewerId: '123456789', hostId: '987654321', viewerPub: b64u(generateIdentity().publicKey),
        commitV: b64u(commitNonce(newNonce())), want: 'interactive', viewerName, platform: 'linux', appVersion: '0.1.0'
      }).success
    for (const name of VISIBLE) expect(request(name), name).toBe(true)
    for (const ch of INVISIBLE) expect(request(`PC${ch}de Ana`), `U+${ch.codePointAt(0)?.toString(16)}`).toBe(false)
    expect(request('x'.repeat(C.DEVICE_NAME_MAX))).toBe(true)
    expect(request('x'.repeat(C.DEVICE_NAME_MAX + 1))).toBe(false)
  })
})
