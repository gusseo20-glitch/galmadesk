import { describe, expect, it } from 'vitest'
import { randomBytes } from 'node:crypto'
import { b64u } from '@core/encoding'
import * as C from './constants'
import {
  INIT_CHANNEL,
  IPC_CHANNEL_KIND,
  IPC_EVENT_CHANNELS,
  IPC_EVENT_ROLES,
  IPC_INVOKE_CHANNELS,
  IPC_ROLES,
  IPC_SEND_CHANNELS,
  WINDOW_ROLES,
  isInitChannel,
  type IpcInvokeChannel,
  type IpcSendChannel
} from './ipc'
import { IPC_INVOKE_SCHEMAS, IPC_SEND_SCHEMAS } from './ipc-schemas'

const sorted = (values: Iterable<string>): string[] => [...values].sort()
const CHANNEL_NAME = /^[a-z][A-Za-z]*:[a-z][A-Za-z]*$/

describe('IPC maps stay in step', () => {
  it('every invoke channel has a schema and a role entry, and nothing else has', () => {
    expect(sorted(Object.keys(IPC_INVOKE_SCHEMAS))).toEqual(sorted(IPC_INVOKE_CHANNELS))
    expect(sorted(Object.keys(IPC_SEND_SCHEMAS))).toEqual(sorted(IPC_SEND_CHANNELS))
    expect(sorted(Object.keys(IPC_ROLES))).toEqual(sorted([...IPC_INVOKE_CHANNELS, ...IPC_SEND_CHANNELS]))
    expect(sorted(Object.keys(IPC_CHANNEL_KIND))).toEqual(sorted(Object.keys(IPC_ROLES)))
    expect(sorted(Object.keys(IPC_EVENT_ROLES))).toEqual(sorted(IPC_EVENT_CHANNELS))
    // a name is never both an invoke and a send channel (they share one role map)
    expect(IPC_INVOKE_CHANNELS.filter((channel) => (IPC_SEND_CHANNELS as readonly string[]).includes(channel))).toEqual([])
  })

  it('channel names are well formed and every role list is non-empty and valid', () => {
    for (const [channel, roles] of [...Object.entries(IPC_ROLES), ...Object.entries(IPC_EVENT_ROLES)]) {
      expect(channel, channel).toMatch(CHANNEL_NAME)
      expect(roles.length, channel).toBeGreaterThan(0)
      expect(new Set(roles).size, channel).toBe(roles.length)
      for (const role of roles) expect(WINDOW_ROLES, channel).toContain(role)
    }
  })

  it('there is exactly one getInit channel per role, callable by that role only', () => {
    const initChannels = IPC_INVOKE_CHANNELS.filter(isInitChannel)
    expect(sorted(initChannels)).toEqual(sorted(Object.values(INIT_CHANNEL)))
    for (const role of WINDOW_ROLES) {
      expect(INIT_CHANNEL[role]).toBe(`${role}:getInit`)
      expect(IPC_ROLES[INIT_CHANNEL[role]]).toEqual([role])
    }
    expect(IPC_SEND_CHANNELS.filter(isInitChannel)).toEqual([])
  })

  it('security-sensitive channels are reserved to the window that owns the decision', () => {
    expect(IPC_ROLES['accept:respond']).toEqual(['accept'])
    expect(IPC_ROLES['sessions:setPermissions']).toEqual(['indicator'])
    expect(IPC_ROLES['config:update']).toEqual(['main'])
    expect(IPC_ROLES['security:setUnattendedPassword']).toEqual(['main'])
    expect(IPC_ROLES['host:input']).toEqual(['host'])
    expect(IPC_ROLES['files:list']).toEqual(['host'])
    // the windows that talk to the remote side can never reach settings, peers or consent
    for (const [channel, roles] of Object.entries(IPC_ROLES)) {
      if (/^(config|security|peers|accept|device|server|connect|system):/.test(channel)) {
        expect(roles, channel).not.toContain('host')
        expect(roles, channel).not.toContain('viewer')
      }
    }
  })

  it('every schema describes an argument LIST of at most one argument', () => {
    const all = { ...IPC_INVOKE_SCHEMAS, ...IPC_SEND_SCHEMAS }
    for (const [channel, schema] of Object.entries(all)) {
      const none = schema.safeParse([]).success
      expect(schema.safeParse([{}, {}]).success, `${channel} accepts two arguments`).toBe(false)
      expect(schema.safeParse(undefined).success, `${channel} accepts a non-list`).toBe(false)
      if (none) expect(schema.safeParse([{}]).success, `${channel} takes no argument`).toBe(false)
    }
  })
})

describe('argument schemas', () => {
  const invoke = (channel: IpcInvokeChannel, ...args: unknown[]): boolean => IPC_INVOKE_SCHEMAS[channel].safeParse(args).success
  const send = (channel: IpcSendChannel, ...args: unknown[]): boolean => IPC_SEND_SCHEMAS[channel].safeParse(args).success
  const permissions = { control: true, clipboard: false, files: false }

  it('main window calls', () => {
    expect(invoke('connect:start', { id: '123 456 789', viewOnly: false })).toBe(true)
    expect(invoke('connect:start', { id: '123 456 789' })).toBe(false)
    expect(invoke('connect:start', { id: 'x'.repeat(33), viewOnly: false })).toBe(false)
    expect(invoke('config:update', { general: { theme: 'dark' } })).toBe(true)
    expect(invoke('config:update', { security: { unattended: null } })).toBe(false)
    expect(invoke('security:setUnattendedPassword', { password: null })).toBe(true)
    expect(invoke('security:setUnattendedPassword', { password: 'x'.repeat(C.PASSWORD_MAX + 1) })).toBe(false)
    expect(invoke('peers:update', { id: '123456789', alias: 'Casa' })).toBe(true)
    expect(invoke('peers:update', { id: '123456789', alias: null, favorite: true })).toBe(true)
    expect(invoke('peers:update', { id: '123456789', alias: 'a\nb' })).toBe(false)
    expect(invoke('peers:update', { id: '123456789', favorite: undefined })).toBe(false)
    expect(invoke('peers:remove', { id: '12345678' })).toBe(false)
    expect(invoke('system:open', { target: 'logs-folder' })).toBe(true)
    expect(invoke('system:open', { target: 'https://example.org' })).toBe(false)
    expect(invoke('system:open', { target: '/etc/passwd' })).toBe(false)
    expect(invoke('server:test', { url: 'wss://signal.example.org' })).toBe(true)
    expect(invoke('main:getInit')).toBe(true)
    expect(invoke('main:getInit', {})).toBe(false)
  })

  it('consent and session calls', () => {
    const decision = { sessionId: 's-1', accept: true, permissions, remember: false }
    expect(invoke('accept:respond', decision)).toBe(true)
    expect(invoke('accept:respond', { ...decision, permissions: { ...permissions, audio: true } })).toBe(false)
    expect(invoke('accept:respond', { ...decision, accept: 'yes' })).toBe(false)
    expect(invoke('accept:respond', { ...decision, sessionId: '../x' })).toBe(false)
    expect(invoke('sessions:setPermissions', { sessionId: 's-1', permissions })).toBe(true)
    expect(invoke('chat:send', { sessionId: 's-1', text: '' })).toBe(false)
    expect(invoke('chat:send', { sessionId: 's-1', text: 'x'.repeat(C.CHAT_MAX_CHARS + 1) })).toBe(false)
    expect(invoke('viewer:submitPassword', { password: 'secreto', remember: true })).toBe(true)
    expect(invoke('viewer:retry', { want: 'password', trustNewKey: false })).toBe(true)
    expect(invoke('viewer:retry', { want: 'interactive,password', trustNewKey: false })).toBe(false)
    expect(invoke('indicator:setLayout', { layout: 'chat' })).toBe(true)
    expect(invoke('indicator:setLayout', { layout: 'hidden' })).toBe(false)
  })

  it('WebRTC plumbing', () => {
    expect(invoke('rtc:sendDescription', { type: 'offer', sdp: 'v=0\r\n' })).toBe(true)
    expect(invoke('rtc:sendDescription', { type: 'rollback', sdp: 'v=0\r\n' })).toBe(false)
    expect(invoke('rtc:sendDescription', { type: 'offer', sdp: 'x'.repeat(C.SDP_MAX_CHARS + 1) })).toBe(false)
    expect(invoke('rtc:sendDescription', { type: 'offer', sdp: 'v=0', seq: 5 })).toBe(false) // main numbers descriptions
    expect(invoke('rtc:verify', { fingerprint: 'sha-256 AB:CD' })).toBe(true)
    expect(invoke('rtc:verify', { fingerprint: '' })).toBe(false)
    expect(send('rtc:candidate', { candidate: null })).toBe(true)
    expect(send('rtc:candidate', { candidate: { candidate: 'candidate:1 1 udp 1 192.0.2.1 9 typ host', sdpMid: '0', sdpMLineIndex: 0, usernameFragment: null } })).toBe(true)
    expect(send('rtc:candidate', {})).toBe(false)
    expect(send('rtc:status', { state: 'reconnecting' })).toBe(true)
    expect(send('rtc:status', { state: 'peer-bye', reason: 'hangup' })).toBe(true)
    expect(send('rtc:status', { state: 'failed', reason: 'capture-failed', detail: 'NotReadableError' })).toBe(true)
    expect(send('rtc:status', { state: 'failed', reason: 'declined', detail: '' })).toBe(false)
    expect(send('rtc:status', { state: 'connected' })).toBe(false)
  })

  it('host engine input batches are validated message by message', () => {
    expect(send('host:input', [{ t: 'm', d: '1', x: 0.5, y: 0.5 }, { t: 'k', code: 'KeyA', down: true, mods: 0 }, { t: 'r' }])).toBe(true)
    expect(send('host:input', [])).toBe(false)
    expect(send('host:input', [{ t: 'm', d: '1', x: 2, y: 0.5 }])).toBe(false)
    expect(send('host:input', [{ t: 'k', code: 'KeyA', down: true, mods: 0, extra: 1 }])).toBe(false)
    expect(send('host:input', Array(C.INPUT_BATCH_MAX + 1).fill({ t: 'r' }))).toBe(false)
    expect(send('host:action', { name: 'lock' })).toBe(true)
    expect(send('host:action', { name: 'shutdown' })).toBe(false)
    expect(send('host:chat', { id: 'v1', text: 'hola', ts: 1 })).toBe(true)
    expect(send('session:clipboard', { text: 'x'.repeat(C.CLIPBOARD_MAX_BYTES + 1) })).toBe(false)
  })

  it('file calls', () => {
    expect(invoke('files:openRead', { id: 1, path: '/home/ana/foto.png' })).toBe(true)
    expect(invoke('files:openRead', { id: 0, path: '/x' })).toBe(false)
    expect(invoke('files:openRead', { id: 1, path: '' })).toBe(false)
    expect(invoke('files:read', { id: 1, offset: 0, length: C.FILE_IPC_BLOCK_BYTES })).toBe(true)
    expect(invoke('files:read', { id: 1, offset: 0, length: C.FILE_IPC_BLOCK_BYTES + 1 })).toBe(false)
    expect(invoke('files:read', { id: 1, offset: -1, length: 1 })).toBe(false)
    expect(invoke('files:openWrite', { id: 2, name: 'informe.pdf', size: 10 })).toBe(true)
    expect(invoke('files:openWrite', { id: 2, name: 'informe.pdf', size: C.FILE_MAX_BYTES + 1 })).toBe(false)
    expect(invoke('files:write', { id: 2, data: new Uint8Array(16) })).toBe(true)
    expect(invoke('files:write', { id: 2, data: Buffer.alloc(16) })).toBe(true) // what main really receives
    expect(invoke('files:write', { id: 2, data: new Uint8Array(0) })).toBe(false)
    expect(invoke('files:write', { id: 2, data: new Uint8Array(C.FILE_IPC_BLOCK_BYTES + 1) })).toBe(false)
    expect(invoke('files:write', { id: 2, data: [1, 2, 3] })).toBe(false)
    expect(invoke('files:write', { id: 2, data: 'abc' })).toBe(false)
    expect(invoke('files:closeWrite', { id: 2, sha256: b64u(randomBytes(32)) })).toBe(true)
    expect(invoke('files:closeWrite', { id: 2, sha256: 'abc' })).toBe(false)
    expect(invoke('files:list', { path: null })).toBe(true)
    expect(invoke('files:list', { path: '' })).toBe(true)
    expect(invoke('files:list', {})).toBe(false)
    expect(send('files:abort', { id: 3 })).toBe(true)
  })
})

describe('files:grant (changelog A5)', () => {
  it('is a viewer-only send channel that the page cannot use', async () => {
    const { PRELOAD_ONLY_CHANNELS } = await import('./ipc')
    expect(PRELOAD_ONLY_CHANNELS).toEqual(['files:grant'])
    expect(IPC_ROLES['files:grant']).toEqual(['viewer'])
    expect(IPC_CHANNEL_KIND['files:grant']).toBe('send')
    for (const channel of PRELOAD_ONLY_CHANNELS) expect(IPC_SEND_CHANNELS).toContain(channel)
  })

  it('takes exactly one non-empty path without NUL', () => {
    const schema = IPC_SEND_SCHEMAS['files:grant']
    expect(schema.safeParse([{ path: '/home/u/a.txt' }]).success).toBe(true)
    expect(schema.safeParse([{ path: 'C:\\Users\\u\\a.txt' }]).success).toBe(true)
    expect(schema.safeParse([{ path: '' }]).success).toBe(false)
    expect(schema.safeParse([{ path: '/a\u0000b' }]).success).toBe(false)
    expect(schema.safeParse([{ path: 'x'.repeat(C.FS_PATH_MAX + 1) }]).success).toBe(false)
    expect(schema.safeParse([{ path: '/a', extra: 1 }]).success).toBe(false)
    expect(schema.safeParse([]).success).toBe(false)
  })
})
