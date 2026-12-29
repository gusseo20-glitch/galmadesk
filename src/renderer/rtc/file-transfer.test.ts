import { afterEach, describe, expect, it, vi } from 'vitest'
import { FILE_ACK_WINDOW_BYTES, FILE_BUFFER_HIGH_BYTES, FILE_CHUNK_BYTES, FILE_MAX_CONCURRENT, FS_REQUEST_TIMEOUT_MS } from '@shared/constants'
import { HostControlMessageSchema, ViewerControlMessageSchema, type ControlMessage, type FsErrorCode, type SessionRole } from '@shared/protocol'
import { createTransferEngine, fsErrorToTransferError, type TransferEngine } from './file-transfer'
import type { RtcBridge } from './types'

// ───────────────────────────── fakes ─────────────────────────────

async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  let binary = ''
  for (const byte of digest) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function bytesOf(size: number, seed = 1): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(size)
  let x = seed
  for (let i = 0; i < size; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff
    out[i] = x >>> 16
  }
  return out
}

/** The `files:*` side of main for one device: files in memory, the same checks in miniature. */
function fakeMain() {
  const disk = new Map<string, Uint8Array<ArrayBuffer>>()
  const saved = new Map<string, Uint8Array<ArrayBuffer>>()
  const reads = new Map<number, { data: Uint8Array<ArrayBuffer>; pos: number }>()
  const writes = new Map<number, { name: string; size: number; parts: Uint8Array<ArrayBuffer>[]; received: number }>()
  const aborted: number[] = []
  const state = { writeDelayMs: 0, corrupt: false, refuseWrite: null as null | 'not-permitted' | 'no-space', maxBlock: 0 }
  const invoke = async (channel: string, args: Record<string, unknown>): Promise<unknown> => {
    const id = args['id'] as number
    switch (channel) {
      case 'files:openRead': {
        const data = disk.get(args['path'] as string)
        if (!data) return { ok: false, error: 'not-found' }
        reads.set(id, { data, pos: 0 })
        return { ok: true, name: (args['path'] as string).split('/').pop()!, size: data.byteLength }
      }
      case 'files:read': {
        const handle = reads.get(id)
        if (!handle || handle.pos !== args['offset']) return { ok: false, error: 'io-error' }
        const data = handle.data.slice(handle.pos, handle.pos + (args['length'] as number))
        handle.pos += data.byteLength
        return { ok: true, data }
      }
      case 'files:closeRead': {
        const handle = reads.get(id)
        reads.delete(id)
        if (!handle || handle.pos !== handle.data.byteLength) return { ok: false, error: 'size-mismatch' }
        return { ok: true, sha256: await sha256(handle.data) }
      }
      case 'files:openWrite':
        if (state.refuseWrite) return { ok: false, reason: state.refuseWrite }
        writes.set(id, { name: args['name'] as string, size: args['size'] as number, parts: [], received: 0 })
        return { ok: true }
      case 'files:write': {
        const handle = writes.get(id)
        if (!handle) return { ok: false, error: 'io-error' }
        const data = args['data'] as Uint8Array<ArrayBuffer>
        state.maxBlock = Math.max(state.maxBlock, data.byteLength)
        if (state.writeDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, state.writeDelayMs))
        if (!writes.has(id)) return { ok: false, error: 'io-error' }
        handle.parts.push(data.slice())
        handle.received += data.byteLength
        return { ok: true, received: handle.received }
      }
      case 'files:closeWrite': {
        const handle = writes.get(id)
        writes.delete(id)
        if (!handle) return { ok: false, error: 'io-error' }
        const whole = new Uint8Array(handle.received)
        let offset = 0
        for (const part of handle.parts) {
          whole.set(part, offset)
          offset += part.byteLength
        }
        if (state.corrupt && whole.byteLength > 0) whole[0] = whole[0]! ^ 1
        if (whole.byteLength !== handle.size) return { ok: false, error: 'size-mismatch' }
        if ((await sha256(whole)) !== args['sha256']) return { ok: false, error: 'hash-mismatch' }
        saved.set(handle.name, whole)
        return { ok: true, name: handle.name }
      }
    }
    throw new Error(`unexpected channel ${channel}`)
  }
  const send = (channel: string, args: { id: number }): void => {
    if (channel !== 'files:abort') throw new Error(`unexpected channel ${channel}`)
    aborted.push(args.id)
    reads.delete(args.id)
    writes.delete(args.id)
  }
  return { disk, saved, reads, writes, aborted, state, bridge: { invoke, send } as unknown as Pick<RtcBridge, 'invoke' | 'send'> }
}

interface FakeChannel {
  label: string
  readyState: string
  bufferedAmount: number
  bufferedAmountLowThreshold: number
  binaryType: string
  onopen: (() => void) | null
  onclose: (() => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onbufferedamountlow: (() => void) | null
  send(data: string | Uint8Array): void
  close(): void
  peer: FakeChannel
  frames: number[]
}

/** Two ends of one data channel; frames are delivered in order, one task each. */
function channelPair(label: string, watch: { maxBuffered: number }): [FakeChannel, FakeChannel] {
  const make = (): FakeChannel => ({
    label, readyState: 'connecting', bufferedAmount: 0, bufferedAmountLowThreshold: 0, binaryType: 'blob',
    onopen: null, onclose: null, onmessage: null, onbufferedamountlow: null, frames: [], peer: null as unknown as FakeChannel,
    send(data) {
      if (this.readyState !== 'open') throw new Error('channel not open')
      const payload = typeof data === 'string' ? data : data.slice().buffer
      const size = typeof data === 'string' ? data.length : data.byteLength
      this.frames.push(size)
      this.bufferedAmount += size
      watch.maxBuffered = Math.max(watch.maxBuffered, this.bufferedAmount)
      setTimeout(() => {
        const before = this.bufferedAmount
        this.bufferedAmount -= size
        if (before > this.bufferedAmountLowThreshold && this.bufferedAmount <= this.bufferedAmountLowThreshold) this.onbufferedamountlow?.()
        if (this.peer.readyState === 'open') this.peer.onmessage?.({ data: payload })
      }, 0)
    },
    close() {
      if (this.readyState === 'closed') return
      this.readyState = 'closed'
      const peer = this.peer
      setTimeout(() => {
        if (peer.readyState === 'closed') return
        peer.readyState = 'closed'
        peer.onclose?.()
      }, 0)
    }
  })
  const a = make()
  const b = make()
  a.peer = b
  b.peer = a
  return [a, b]
}

function world() {
  const main = { viewer: fakeMain(), host: fakeMain() }
  const allowed = { viewer: true, host: true }
  const control: ControlMessage[] = []
  const channels: FakeChannel[] = []
  const watch = { maxBuffered: 0 }
  const requestFailures: { reqId: number; error: FsErrorCode }[] = []
  const closedByReceiver: string[] = []
  let reqId = 0
  let outstanding = 0
  let maxOutstanding = 0
  const engines = {} as Record<SessionRole, TransferEngine>
  const make = (role: SessionRole): TransferEngine => {
    const peer: SessionRole = role === 'viewer' ? 'host' : 'viewer'
    return createTransferEngine({
      role,
      bridge: main[role].bridge,
      allowed: () => allowed[role],
      nextReqId: () => ++reqId,
      onRequestFailed: (id, error) => {
        requestFailures.push({ reqId: id, error })
        setTimeout(() => engines.viewer.failRequest(id, error), 0)
      },
      sendControl: (message) => {
        // Everything that leaves must be a valid message of that direction.
        const schema = role === 'viewer' ? ViewerControlMessageSchema : HostControlMessageSchema
        expect(schema.safeParse(message).success, JSON.stringify(message)).toBe(true)
        control.push(message)
        if (message.t === 'file-offer' && role === 'viewer') maxOutstanding = Math.max(maxOutstanding, ++outstanding)
        if ((message.t === 'file-result' || message.t === 'file-reject') && role === 'host') outstanding--
        setTimeout(() => {
          if (message.t === 'fs-get') engines.host.send({ path: message.path, name: '', size: 0 }, message.reqId)
          else engines[peer].onControl(message)
        }, 0)
        return true
      },
      openChannel: (label) => {
        const [mine, theirs] = channelPair(label, watch)
        channels.push(mine)
        setTimeout(() => {
          mine.readyState = theirs.readyState = 'open'
          if (!engines[peer].onChannel(theirs as unknown as RTCDataChannel)) {
            closedByReceiver.push(label)
            theirs.close()
          }
          mine.onopen?.()
        }, 0)
        return mine as unknown as RTCDataChannel
      }
    })
  }
  engines.viewer = make('viewer')
  engines.host = make('host')
  const settle = async (until: () => boolean, ms = 5_000): Promise<void> => {
    const deadline = Date.now() + ms
    while (!until()) {
      if (Date.now() > deadline) throw new Error('did not settle')
      await new Promise((resolve) => setTimeout(resolve, 1))
    }
  }
  const idle = (): boolean => engines.viewer.busy === 0 && engines.host.busy === 0
  return { main, allowed, control, channels, watch, requestFailures, closedByReceiver, viewer: engines.viewer, host: engines.host, settle, idle, stats: () => ({ maxOutstanding }) }
}

afterEach(() => vi.useRealTimers())

// ───────────────────────────── tests ─────────────────────────────

describe('file transfer: upload (viewer -> host)', () => {
  it('sends a file in 64 KiB frames, verifies the hash and reports it done on both sides', async () => {
    const w = world()
    const data = bytesOf(3 * 1024 * 1024 + 17)
    w.main.viewer.disk.set('/home/v/informe.pdf', data)
    const key = w.viewer.send({ path: '/home/v/informe.pdf', name: 'informe.pdf', size: data.byteLength })
    expect(w.viewer.views()).toMatchObject([{ key, direction: 'upload', status: 'queued', name: 'informe.pdf' }])
    await w.settle(w.idle)
    expect(w.viewer.views()).toMatchObject([{ key, status: 'done', transferred: data.byteLength, size: data.byteLength, error: null }])
    expect(w.host.views()).toMatchObject([{ direction: 'upload', status: 'done', savedName: 'informe.pdf', showInFolderId: 1 }])
    expect(w.main.host.saved.get('informe.pdf')).toEqual(data)
    expect(w.control.map((message) => message.t)).toEqual(['file-offer', 'file-accept', 'file-done', 'file-result'])
    expect(w.control[0]).toMatchObject({ id: 1, name: 'informe.pdf', size: data.byteLength })
    const frames = w.channels[0]!.frames
    expect(Math.max(...frames)).toBe(FILE_CHUNK_BYTES)
    expect(frames.reduce((sum, size) => sum + size, 0)).toBe(data.byteLength)
    expect(w.channels[0]!.label).toBe('f:1')
    // nothing is left open in main, nothing was aborted
    expect([w.main.viewer.reads.size, w.main.host.writes.size, w.main.viewer.aborted, w.main.host.aborted]).toEqual([0, 0, [], []])
  })

  it('sends an empty file', async () => {
    const w = world()
    w.main.viewer.disk.set('/v/vacio.txt', new Uint8Array(0))
    w.viewer.send({ path: '/v/vacio.txt', name: 'vacio.txt', size: 0 })
    await w.settle(w.idle)
    expect(w.viewer.views()[0]).toMatchObject({ status: 'done', size: 0 })
    expect(w.main.host.saved.get('vacio.txt')).toEqual(new Uint8Array(0))
  })

  it('respects the channel buffer and the acknowledgement window with a slow receiver', async () => {
    const w = world()
    w.main.host.state.writeDelayMs = 2
    const data = bytesOf(12 * 1024 * 1024, 7)
    w.main.viewer.disk.set('/v/grande.bin', data)
    w.viewer.send({ path: '/v/grande.bin', name: 'grande.bin', size: data.byteLength })
    let maxUnwritten = 0
    const probe = setInterval(() => {
      const sent = w.channels[0]?.frames.reduce((sum, size) => sum + size, 0) ?? 0
      const written = w.main.host.writes.get(1)?.received ?? sent
      maxUnwritten = Math.max(maxUnwritten, sent - written)
    }, 1)
    await w.settle(w.idle, 20_000)
    clearInterval(probe)
    expect(w.viewer.views()[0]).toMatchObject({ status: 'done' })
    expect(w.main.host.saved.get('grande.bin')).toEqual(data)
    expect(w.watch.maxBuffered).toBeLessThanOrEqual(FILE_BUFFER_HIGH_BYTES + FILE_CHUNK_BYTES)
    expect(maxUnwritten).toBeLessThanOrEqual(FILE_ACK_WINDOW_BYTES)
    expect(maxUnwritten).toBeGreaterThan(0)
    expect(w.main.host.state.maxBlock).toBeLessThanOrEqual(1024 * 1024)
  })

  it(`keeps at most ${FILE_MAX_CONCURRENT} offers outstanding and finishes the whole queue`, async () => {
    const w = world()
    for (let i = 0; i < 5; i++) {
      w.main.viewer.disk.set(`/v/f${i}`, bytesOf(200_000 + i, i + 1))
      w.viewer.send({ path: `/v/f${i}`, name: `f${i}`, size: 200_000 + i })
    }
    expect(w.viewer.views().map((view) => view.status)).toEqual(['queued', 'queued', 'queued', 'queued', 'queued'])
    await w.settle(w.idle)
    expect(w.viewer.views().every((view) => view.status === 'done')).toBe(true)
    expect(w.stats().maxOutstanding).toBe(FILE_MAX_CONCURRENT)
    expect(w.main.host.saved.size).toBe(5)
    // ids of the viewer are odd and grow
    expect(w.control.filter((message) => message.t === 'file-offer').map((message) => message.id)).toEqual([1, 3, 5, 7, 9])
  })

  it('fails with not-permitted when the host refuses, and frees the read handle', async () => {
    const w = world()
    w.allowed.host = false
    w.main.viewer.disk.set('/v/a', bytesOf(10))
    w.viewer.send({ path: '/v/a', name: 'a', size: 10 })
    await w.settle(w.idle)
    expect(w.viewer.views()[0]).toMatchObject({ status: 'failed', error: 'not-permitted' })
    expect(w.control.map((message) => message.t)).toEqual(['file-offer', 'file-reject'])
    expect(w.main.viewer.aborted).toEqual([1])
    expect(w.host.views()).toEqual([])
    expect(w.channels).toHaveLength(0)
  })

  it('does not even offer a file while this side knows files are not allowed', async () => {
    const w = world()
    w.allowed.viewer = false
    w.main.viewer.disk.set('/v/a', bytesOf(10))
    w.viewer.send({ path: '/v/a', name: 'a', size: 10 })
    await w.settle(w.idle)
    expect(w.viewer.views()[0]).toMatchObject({ status: 'failed', error: 'not-permitted' })
    expect(w.control).toEqual([])
  })

  it('passes on the refusal of main (no space) as the reject reason', async () => {
    const w = world()
    w.main.host.state.refuseWrite = 'no-space'
    w.main.viewer.disk.set('/v/a', bytesOf(10))
    w.viewer.send({ path: '/v/a', name: 'a', size: 10 })
    await w.settle(w.idle)
    expect(w.viewer.views()[0]).toMatchObject({ status: 'failed', error: 'no-space' })
  })

  it('a file that cannot be opened fails without any message', async () => {
    const w = world()
    w.viewer.send({ path: '/v/missing', name: 'missing', size: 1 })
    await w.settle(w.idle)
    expect(w.viewer.views()[0]).toMatchObject({ status: 'failed', error: 'not-found' })
    expect(w.control).toEqual([])
  })

  it('reports a hash mismatch on both sides and keeps nothing', async () => {
    const w = world()
    w.main.host.state.corrupt = true
    w.main.viewer.disk.set('/v/a', bytesOf(100_000))
    w.viewer.send({ path: '/v/a', name: 'a', size: 100_000 })
    await w.settle(w.idle)
    expect(w.viewer.views()[0]).toMatchObject({ status: 'failed', error: 'hash-mismatch' })
    expect(w.host.views()[0]).toMatchObject({ status: 'failed', error: 'hash-mismatch', savedName: null, showInFolderId: null })
    expect(w.main.host.saved.size).toBe(0)
    expect(w.control.at(-1)).toEqual({ t: 'file-result', id: 1, ok: false, error: 'hash-mismatch' })
  })
})

describe('file transfer: cancelling', () => {
  const started = async (w: ReturnType<typeof world>): Promise<string> => {
    w.main.host.state.writeDelayMs = 2
    w.main.viewer.disk.set('/v/big', bytesOf(6 * 1024 * 1024))
    const key = w.viewer.send({ path: '/v/big', name: 'big', size: 6 * 1024 * 1024 })
    await w.settle(() => (w.main.host.writes.get(1)?.received ?? 0) > 0)
    return key
  }

  it('the sender cancels: the receiver drops its partial file', async () => {
    const w = world()
    const key = await started(w)
    w.viewer.cancel(key)
    await w.settle(w.idle)
    expect(w.viewer.views()[0]).toMatchObject({ status: 'cancelled', error: null })
    expect(w.host.views()[0]).toMatchObject({ status: 'cancelled' })
    expect(w.control.at(-1)).toEqual({ t: 'file-cancel', id: 1 })
    expect(w.main.host.aborted).toEqual([1])
    expect(w.main.viewer.aborted).toEqual([1])
    expect(w.main.host.saved.size).toBe(0)
    expect(w.channels[0]!.readyState).toBe('closed')
  })

  it('the receiver cancels: the sender stops', async () => {
    const w = world()
    await started(w)
    w.host.cancel(w.host.views()[0]!.key)
    await w.settle(w.idle)
    expect(w.host.views()[0]).toMatchObject({ status: 'cancelled' })
    expect(w.viewer.views()[0]).toMatchObject({ status: 'cancelled' })
    expect(w.main.host.aborted).toEqual([1])
    expect(w.main.viewer.reads.size).toBe(0)
  })

  it('revoking the permission cancels every transfer on the host and tells the viewer', async () => {
    const w = world()
    await started(w)
    w.allowed.host = false
    w.host.cancelAll('not-permitted', true)
    await w.settle(w.idle)
    expect(w.host.views()[0]).toMatchObject({ status: 'failed', error: 'not-permitted' })
    expect(w.viewer.views()[0]).toMatchObject({ status: 'cancelled' })
    expect(w.main.host.aborted).toEqual([1])
  })

  it('a channel that closes early is an interrupted transfer', async () => {
    const w = world()
    await started(w)
    w.channels[0]!.peer.close() // the host's end goes away
    await w.settle(() => w.viewer.busy === 0)
    expect(w.viewer.views()[0]).toMatchObject({ status: 'failed', error: 'interrupted' })
    w.host.cancelAll('interrupted', false)
    expect(w.host.views()[0]).toMatchObject({ status: 'failed', error: 'interrupted' })
    expect(w.main.host.aborted).toEqual([1])
  })

  it('a cancelled queued file never produces an offer; a failed one can be retried under the same key', async () => {
    const w = world()
    for (let i = 0; i < 3; i++) w.main.viewer.disk.set(`/v/f${i}`, bytesOf(1000, i + 1))
    const keys = [0, 1, 2].map((i) => w.viewer.send({ path: `/v/f${i}`, name: `f${i}`, size: 1000 }))
    w.viewer.cancel(keys[2]!)
    await w.settle(w.idle)
    expect(w.viewer.views().map((view) => view.status)).toEqual(['done', 'done', 'cancelled'])
    expect(w.control.filter((message) => message.t === 'file-offer')).toHaveLength(2)
    w.viewer.retry(keys[2]!)
    expect(w.viewer.views()[2]).toMatchObject({ key: keys[2], status: 'queued' })
    await w.settle(w.idle)
    expect(w.viewer.views()[2]).toMatchObject({ key: keys[2], status: 'done' })
    expect(w.main.host.saved.has('f2')).toBe(true)
  })
})

describe('file transfer: download (host -> viewer)', () => {
  it('the host offers the requested file with the reqId and the viewer stores it', async () => {
    const w = world()
    const data = bytesOf(1_500_000, 3)
    w.main.host.disk.set('/home/h/foto.png', data)
    const key = w.viewer.download('/home/h/foto.png', 'foto.png')
    expect(w.viewer.views()).toMatchObject([{ key, direction: 'download', status: 'queued', name: 'foto.png', size: 0 }])
    await w.settle(w.idle)
    expect(w.viewer.views()[0]).toMatchObject({ key, status: 'done', size: data.byteLength, transferred: data.byteLength, savedName: 'foto.png', showInFolderId: 2 })
    expect(w.host.views()[0]).toMatchObject({ direction: 'download', status: 'done' })
    expect(w.main.viewer.saved.get('foto.png')).toEqual(data)
    expect(w.control[0]).toEqual({ t: 'fs-get', reqId: 1, path: '/home/h/foto.png' })
    expect(w.control[1]).toMatchObject({ t: 'file-offer', id: 2, reqId: 1 })
    expect(w.channels[0]!.label).toBe('f:2')
  })

  it('a file the host cannot open fails the request', async () => {
    const w = world()
    const key = w.viewer.download('/home/h/nada', 'nada')
    await w.settle(w.idle)
    expect(w.requestFailures).toEqual([{ reqId: 1, error: 'not-found' }])
    expect(w.viewer.views()[0]).toMatchObject({ key, status: 'failed', error: 'not-found' })
  })

  it('the viewer rejects an offer it did not ask for', async () => {
    const w = world()
    w.main.host.disk.set('/h/x', bytesOf(10))
    w.host.send({ path: '/h/x', name: 'x', size: 10 })
    await w.settle(w.idle)
    expect(w.control.map((message) => message.t)).toEqual(['file-offer', 'file-reject'])
    expect(w.control[1]).toMatchObject({ reason: 'unexpected' })
    expect(w.viewer.views()).toEqual([])
    expect(w.main.viewer.writes.size).toBe(0)
  })

  it('an unanswered request times out; a download can be retried', async () => {
    vi.useFakeTimers()
    const sent: ControlMessage[] = []
    let reqId = 0
    const engine = createTransferEngine({
      role: 'viewer', bridge: fakeMain().bridge, allowed: () => true, nextReqId: () => ++reqId,
      sendControl: (message) => (sent.push(message), true), openChannel: () => null
    })
    const key = engine.download('/h/lento', 'lento')
    vi.advanceTimersByTime(FS_REQUEST_TIMEOUT_MS - 1)
    expect(engine.views()[0]).toMatchObject({ status: 'queued' })
    vi.advanceTimersByTime(1)
    expect(engine.views()[0]).toMatchObject({ status: 'failed', error: 'timeout' })
    engine.retry(key)
    expect(engine.views()[0]).toMatchObject({ key, status: 'queued' })
    expect(sent).toEqual([
      { t: 'fs-get', reqId: 1, path: '/h/lento' },
      { t: 'fs-get', reqId: 2, path: '/h/lento' }
    ])
    // an offer for the request that timed out is no longer expected
    engine.onControl({ t: 'file-offer', id: 2, name: 'lento', size: 1, reqId: 1 })
    expect(sent.at(-1)).toEqual({ t: 'file-reject', id: 2, reason: 'unexpected' })
  })
})

describe('file transfer: channels and ids (S1)', () => {
  it('refuses channels that do not belong to an accepted transfer of the peer', async () => {
    const w = world()
    const channel = (label: string): RTCDataChannel => ({ label, readyState: 'open' }) as unknown as RTCDataChannel
    expect(w.host.onChannel(channel('f:1'))).toBe(false) // nothing was offered
    expect(w.host.onChannel(channel('f:2'))).toBe(false) // an id only the host may allocate
    expect(w.host.onChannel(channel('files'))).toBe(false)
    expect(w.host.onChannel(channel('f:0'))).toBe(false)
    w.main.viewer.disk.set('/v/a', bytesOf(300_000))
    w.viewer.send({ path: '/v/a', name: 'a', size: 300_000 })
    await w.settle(w.idle)
    expect(w.host.onChannel(channel('f:1'))).toBe(false) // finished
    expect(w.closedByReceiver).toEqual([])
  })

  it('rejects offers with an id of the wrong parity or one that does not grow', async () => {
    const sent: ControlMessage[] = []
    const main = fakeMain()
    const host = createTransferEngine({ role: 'host', bridge: main.bridge, allowed: () => true, sendControl: (message) => (sent.push(message), true), openChannel: () => null })
    host.onControl({ t: 'file-offer', id: 2, name: 'a', size: 1 })
    expect(sent).toEqual([{ t: 'file-reject', id: 2, reason: 'unexpected' }])
    host.onControl({ t: 'file-offer', id: 5, name: 'a', size: 1 })
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(sent.at(-1)).toEqual({ t: 'file-accept', id: 5 })
    host.onControl({ t: 'file-offer', id: 3, name: 'b', size: 1 })
    expect(sent.at(-1)).toEqual({ t: 'file-reject', id: 3, reason: 'unexpected' })
    // a third concurrent offer of the peer is refused with `busy`
    host.onControl({ t: 'file-offer', id: 7, name: 'c', size: 1 })
    host.onControl({ t: 'file-offer', id: 9, name: 'd', size: 1 })
    expect(sent.at(-1)).toEqual({ t: 'file-reject', id: 9, reason: 'busy' })
  })

  it('more bytes than announced cancel the transfer', async () => {
    const sent: ControlMessage[] = []
    const main = fakeMain()
    const host = createTransferEngine({ role: 'host', bridge: main.bridge, allowed: () => true, sendControl: (message) => (sent.push(message), true), openChannel: () => null })
    host.onControl({ t: 'file-offer', id: 1, name: 'a', size: 10 })
    await new Promise((resolve) => setTimeout(resolve, 5))
    const [mine, theirs] = channelPair('f:1', { maxBuffered: 0 })
    mine.readyState = theirs.readyState = 'open'
    expect(host.onChannel(theirs as unknown as RTCDataChannel)).toBe(true)
    mine.send(new Uint8Array(11))
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(host.views()[0]).toMatchObject({ status: 'failed', error: 'size-mismatch' })
    expect(sent.at(-1)).toEqual({ t: 'file-cancel', id: 1 })
    expect(main.aborted).toEqual([1])
  })
})

describe('file transfer: a sender that ignores flow control', () => {
  it('is cut off instead of filling the memory of the receiver', async () => {
    const sent: ControlMessage[] = []
    const main = fakeMain()
    main.state.writeDelayMs = 50
    const host = createTransferEngine({ role: 'host', bridge: main.bridge, allowed: () => true, sendControl: (message) => (sent.push(message), true), openChannel: () => null })
    host.onControl({ t: 'file-offer', id: 1, name: 'a', size: 64 * 1024 * 1024 })
    await new Promise((resolve) => setTimeout(resolve, 5))
    const [mine, theirs] = channelPair('f:1', { maxBuffered: 0 })
    mine.readyState = theirs.readyState = 'open'
    expect(host.onChannel(theirs as unknown as RTCDataChannel)).toBe(true)
    const chunk = new Uint8Array(FILE_CHUNK_BYTES)
    for (let i = 0; i < 400 && mine.readyState === 'open'; i++) mine.send(chunk) // 25 MiB at once, no waiting for acks
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(host.views()[0]).toMatchObject({ status: 'failed', error: 'io-error' })
    expect(sent.at(-1)).toEqual({ t: 'file-cancel', id: 1 })
    expect(main.aborted).toEqual([1])
  })
})

describe('fsErrorToTransferError', () => {
  it('maps every code', () => {
    expect((['not-permitted', 'not-found', 'not-a-directory', 'not-a-file', 'access-denied', 'too-large', 'busy', 'io-error'] as const).map(fsErrorToTransferError)).toEqual([
      'not-permitted', 'not-found', 'not-found', 'not-found', 'access-denied', 'too-large', 'busy', 'io-error'
    ])
  })
})
