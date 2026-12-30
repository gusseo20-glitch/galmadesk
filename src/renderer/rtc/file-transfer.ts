/**
 * File transfer for both roles (PROTOCOL.md 3.6): one transfer = one id + one data channel `f:<id>`.
 *
 * The engine owns the state machines of outgoing and incoming transfers and nothing else: bytes are
 * read, written and hashed by main (`files:*`), which also applies every permission and path rule;
 * control messages travel through `sendControl`; channels are opened through `openChannel` and handed
 * in through `onChannel`. It has no DOM dependency beyond the RTCDataChannel shape, so it is tested
 * with two engines wired back to back.
 */
import {
  FILE_ACK_INTERVAL_BYTES,
  FILE_ACK_WINDOW_BYTES,
  FILE_BUFFER_HIGH_BYTES,
  FILE_BUFFER_LOW_BYTES,
  FILE_CHANNEL_OPEN_TIMEOUT_MS,
  FILE_CHUNK_BYTES,
  FILE_IPC_BLOCK_BYTES,
  FILE_MAX_CONCURRENT,
  FILE_MAX_QUEUED,
  FS_REQUEST_TIMEOUT_MS
} from '@shared/constants'
import type { FileOpenReadResult, FileOpenWriteResult } from '@shared/ipc'
import {
  FileAckFrameSchema,
  fileChannelLabel,
  nextTransferId,
  parseFileChannelLabel,
  transferIdOwner,
  type ControlMessage,
  type FileOffer,
  type FileRejectReason,
  type FsErrorCode,
  type SessionRole
} from '@shared/protocol'
import type { RtcBridge, TransferError, TransferStatus, TransferView } from './types'

type FileMessage = Extract<ControlMessage, { t: 'file-offer' | 'file-accept' | 'file-reject' | 'file-done' | 'file-result' | 'file-cancel' }>
type FsGetMessage = Extract<ControlMessage, { t: 'fs-get' }>

/** Views of finished transfers kept in the list (the oldest finished ones are dropped first). */
export const TRANSFER_HISTORY_MAX = 200

export interface TransferEngineOptions {
  role: SessionRole
  bridge: Pick<RtcBridge, 'invoke' | 'send'>
  /** Sends one message on the control channel; false when it could not be sent. */
  sendControl(message: FileMessage | FsGetMessage): boolean
  /** Opens the data channel of an outgoing transfer; null when there is no connection. */
  openChannel(label: string): RTCDataChannel | null
  /** The `files` permission as this side knows it (main enforces it again on the host). */
  allowed(): boolean
  /** Viewer only: the request counter shared with `fs-list`. */
  nextReqId?(): number
  /** Host only: a file asked for with `fs-get` could not be opened. */
  onRequestFailed?(reqId: number, error: FsErrorCode): void
  /** `progress`: only byte counts moved; `status`: anything else. */
  onChange?(kind: 'status' | 'progress'): void
}

export interface TransferEngine {
  /** Queues a local file for sending. `reqId`: the `fs-get` it answers (host). Returns the view key. */
  send(file: { path: string; name: string; size: number }, reqId?: number): string
  /** Viewer: `fs-get`; the view exists at once with status `queued`. */
  download(path: string, name: string): string
  /** Viewer: `fs-error` for a pending `fs-get`. False when no download waits for that request. */
  failRequest(reqId: number, error: FsErrorCode): boolean
  /** A `file-*` control message from the peer. */
  onControl(message: FileMessage): void
  /** A data channel opened by the peer. False = not a channel of an accepted transfer: close it. */
  onChannel(channel: RTCDataChannel): boolean
  cancel(key: string): void
  retry(key: string): void
  /** Ends every unfinished transfer. `notify`: tell the peer with `file-cancel`. */
  cancelAll(error: TransferError, notify: boolean): void
  views(): TransferView[]
  /** Unfinished transfers, queued ones included. */
  readonly busy: number
}

const TERMINAL: readonly TransferStatus[] = ['done', 'failed', 'cancelled']

interface Base {
  key: string
  /** Wire id; 0 while none is known. */
  id: number
  name: string
  size: number
  status: TransferStatus
  error: TransferError | null
  channel: RTCDataChannel | null
}

interface Outgoing extends Base {
  dir: 'out'
  path: string
  reqId: number | undefined
  /** Bytes handed to the channel. */
  sent: number
  /** Bytes the receiver says it has persisted. */
  acked: number
  /** A read handle exists in main. */
  handle: boolean
  /** Resolves the wait of the pump (ack, buffer drained, transfer ended). */
  wake: (() => void) | null
}

interface Incoming extends Base {
  dir: 'in'
  /** Viewer: the path asked for (for `retry`); '' on the host. */
  path: string
  /** Viewer: the pending `fs-get`; null once the offer arrived. */
  reqId: number | null
  /** Bytes received on the channel. */
  arrived: number
  /** Bytes main persisted. */
  received: number
  lastAck: number
  pending: Uint8Array<ArrayBuffer>[]
  writing: boolean
  finishing: boolean
  /** A write handle exists in main. */
  handle: boolean
  doneHash: string | null
  savedName: string | null
  timer: ReturnType<typeof setTimeout> | null
}

type Transfer = Outgoing | Incoming

export function fsErrorToTransferError(code: FsErrorCode): TransferError {
  switch (code) {
    case 'not-a-directory':
    case 'not-a-file':
    case 'not-found':
      return 'not-found'
    case 'access-denied':
      return 'access-denied'
    case 'not-permitted':
      return 'not-permitted'
    case 'too-large':
      return 'too-large'
    case 'busy':
      return 'busy'
    case 'io-error':
      return 'io-error'
  }
}

function concat(parts: Uint8Array<ArrayBuffer>[], total: number): Uint8Array<ArrayBuffer> {
  if (parts.length === 1) return parts[0]!
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

export function createTransferEngine(options: TransferEngineOptions): TransferEngine {
  const { role, bridge } = options
  const peerRole: SessionRole = role === 'viewer' ? 'host' : 'viewer'
  /** Every transfer with a view, in the order it was created. */
  let list: Transfer[] = []
  const outgoing = new Map<number, Outgoing>()
  const incoming = new Map<number, Incoming>()
  let lastOwnId = 0
  let lastPeerId = 0
  let keyCounter = 0

  const isLive = (transfer: Transfer): boolean => !TERMINAL.includes(transfer.status)
  const changed = (kind: 'status' | 'progress' = 'status'): void => options.onChange?.(kind)
  const newKey = (): string => `${role === 'viewer' ? 'v' : 'h'}${++keyCounter}`

  const trim = (): void => {
    let excess = list.filter((transfer) => !isLive(transfer)).length - TRANSFER_HISTORY_MAX
    if (excess <= 0) return
    list = list.filter((transfer) => isLive(transfer) || excess-- <= 0)
  }

  const closeChannel = (transfer: Transfer): void => {
    const channel = transfer.channel
    transfer.channel = null
    if (!channel) return
    channel.onopen = null
    channel.onmessage = null
    channel.onclose = null
    channel.onbufferedamountlow = null
    try {
      channel.close()
    } catch {
      // already closed
    }
  }

  /** The one way a transfer reaches a terminal state. */
  const finish = (transfer: Transfer, status: 'done' | 'failed' | 'cancelled', error: TransferError | null, notifyPeer: boolean): void => {
    if (!isLive(transfer)) return
    // The peer knows the transfer once an offer travelled (ours was sent, or theirs arrived).
    const hadOffer = transfer.id !== 0 && (transfer.dir === 'in' || transfer.status !== 'queued')
    // After the hash check the sender closes the channel (it may not have read `file-result` yet).
    const leaveChannel = transfer.dir === 'in' && transfer.finishing
    transfer.status = status
    transfer.error = error
    if (transfer.dir === 'in') {
      if (transfer.timer) clearTimeout(transfer.timer)
      transfer.timer = null
      transfer.pending = []
      if (status === 'done') transfer.received = transfer.size
    } else {
      transfer.wake?.()
      transfer.wake = null
      if (status === 'done') transfer.sent = transfer.acked = transfer.size
    }
    if (status !== 'done') {
      if (notifyPeer && hadOffer) options.sendControl({ t: 'file-cancel', id: transfer.id })
      // Drops the handle in main; a write handle's `.part` file is deleted with it.
      if (transfer.handle) bridge.send('files:abort', { id: transfer.id })
    }
    transfer.handle = false
    if (leaveChannel && transfer.channel) {
      transfer.channel.onmessage = null
      transfer.channel.onclose = null
      transfer.channel = null
    } else closeChannel(transfer)
    if (transfer.id !== 0) (transfer.dir === 'out' ? outgoing : incoming).delete(transfer.id)
    trim()
    changed()
    startQueued()
  }

  // ───────────────────────────── sending ─────────────────────────────

  const waitFor = (transfer: Outgoing): Promise<void> =>
    new Promise((resolve) => {
      transfer.wake = resolve
    })

  const pump = async (transfer: Outgoing): Promise<void> => {
    const id = transfer.id
    let offset = 0
    while (offset < transfer.size) {
      if (!isLive(transfer)) return
      const length = Math.min(FILE_IPC_BLOCK_BYTES, transfer.size - offset)
      const block = await bridge.invoke('files:read', { id, offset, length })
      if (!isLive(transfer)) return
      if (!block.ok) return finish(transfer, 'failed', block.error, true)
      // A short block means the file shrank while it was being sent.
      if (block.data.byteLength !== length) return finish(transfer, 'failed', 'size-mismatch', true)
      for (let position = 0; position < length; position += FILE_CHUNK_BYTES) {
        const chunk = block.data.subarray(position, Math.min(length, position + FILE_CHUNK_BYTES))
        for (;;) {
          const channel = transfer.channel
          if (!isLive(transfer) || !channel) return
          // Back-pressure: the channel's own buffer, and what the receiver has not persisted yet.
          if (channel.bufferedAmount <= FILE_BUFFER_HIGH_BYTES && transfer.sent + chunk.byteLength - transfer.acked <= FILE_ACK_WINDOW_BYTES) break
          await waitFor(transfer)
        }
        try {
          // A view over exactly this chunk; the channel copies it.
          transfer.channel!.send(chunk as Uint8Array<ArrayBuffer>)
        } catch {
          return finish(transfer, 'failed', 'interrupted', true)
        }
        transfer.sent += chunk.byteLength
      }
      offset += length
      changed('progress')
    }
    const closed = await bridge.invoke('files:closeRead', { id })
    transfer.handle = false
    if (!isLive(transfer)) return
    if (!closed.ok) return finish(transfer, 'failed', closed.error, true)
    transfer.status = 'verifying'
    changed()
    if (!options.sendControl({ t: 'file-done', id, sha256: closed.sha256 })) finish(transfer, 'failed', 'interrupted', false)
  }

  const onAccepted = (transfer: Outgoing): void => {
    const channel = options.openChannel(fileChannelLabel(transfer.id))
    if (!channel) return finish(transfer, 'failed', 'interrupted', true)
    transfer.channel = channel
    channel.binaryType = 'arraybuffer'
    channel.bufferedAmountLowThreshold = FILE_BUFFER_LOW_BYTES
    channel.onbufferedamountlow = () => transfer.wake?.()
    channel.onmessage = (event: MessageEvent) => {
      if (typeof event.data !== 'string' || event.data.length > 64) return
      let frame: unknown
      try {
        frame = JSON.parse(event.data)
      } catch {
        return
      }
      const ack = FileAckFrameSchema.safeParse(frame)
      if (!ack.success || ack.data.n < transfer.acked || ack.data.n > transfer.sent) return
      transfer.acked = ack.data.n
      transfer.wake?.()
    }
    channel.onclose = () => {
      // Closing is this side's job: a channel that goes away first is a failed transfer.
      if (transfer.channel === channel) finish(transfer, 'failed', 'interrupted', false)
    }
    const opened = (): void => {
      if (!isLive(transfer) || transfer.status !== 'offered') return
      transfer.status = 'active'
      changed()
      pump(transfer).catch(() => finish(transfer, 'failed', 'io-error', true))
    }
    if (channel.readyState === 'open') opened()
    else channel.onopen = opened
  }

  /** Offers the next queued files while fewer than FILE_MAX_CONCURRENT of this side's offers are outstanding. */
  const startQueued = (): void => {
    for (const transfer of list) {
      if (outgoing.size >= FILE_MAX_CONCURRENT) return
      if (transfer.dir !== 'out' || transfer.status !== 'queued' || transfer.id !== 0) continue
      void offer(transfer)
    }
  }

  const offer = async (transfer: Outgoing): Promise<void> => {
    if (!options.allowed()) {
      if (transfer.reqId !== undefined) options.onRequestFailed?.(transfer.reqId, 'not-permitted')
      return finish(transfer, 'failed', 'not-permitted', false)
    }
    const id = (lastOwnId = nextTransferId(role, lastOwnId))
    transfer.id = id
    outgoing.set(id, transfer) // holds the slot from here on
    let opened: FileOpenReadResult
    try {
      opened = await bridge.invoke('files:openRead', { id, path: transfer.path })
    } catch {
      opened = { ok: false, error: 'io-error' }
    }
    if (!isLive(transfer)) {
      // Cancelled while main was opening the file.
      if (opened.ok) bridge.send('files:abort', { id })
      return
    }
    if (!opened.ok) {
      if (transfer.reqId !== undefined) options.onRequestFailed?.(transfer.reqId, opened.error)
      return finish(transfer, 'failed', fsErrorToTransferError(opened.error), false)
    }
    transfer.handle = true
    // The name main returns is sanitised and always passes the wire schema.
    transfer.name = opened.name
    transfer.size = opened.size
    transfer.status = 'offered'
    const sent = options.sendControl({ t: 'file-offer', id, name: opened.name, size: opened.size, ...(transfer.reqId !== undefined ? { reqId: transfer.reqId } : {}) })
    if (!sent) return finish(transfer, 'failed', 'interrupted', false)
    changed()
  }

  // ───────────────────────────── receiving ─────────────────────────────

  const sendAck = (transfer: Incoming): void => {
    const channel = transfer.channel
    if (!channel || channel.readyState !== 'open') return
    try {
      channel.send(JSON.stringify({ t: 'ack', n: transfer.received }))
      transfer.lastAck = transfer.received
    } catch {
      // The channel is going away; its close handler ends the transfer.
    }
  }

  const maybeFinish = (transfer: Incoming): void => {
    if (!isLive(transfer) || transfer.finishing || transfer.writing || transfer.doneHash === null || transfer.received !== transfer.size) return
    transfer.finishing = true
    const id = transfer.id
    bridge
      .invoke('files:closeWrite', { id, sha256: transfer.doneHash })
      .catch(() => ({ ok: false as const, error: 'io-error' as const }))
      .then((result) => {
        // main dropped the handle either way (a failed check deletes the `.part` file).
        transfer.handle = false
        if (!isLive(transfer)) return
        if (result.ok) {
          transfer.savedName = result.name
          options.sendControl({ t: 'file-result', id, ok: true })
          finish(transfer, 'done', null, false)
        } else {
          options.sendControl({ t: 'file-result', id, ok: false, error: result.error })
          finish(transfer, 'failed', result.error, false)
        }
      })
  }

  /** Writes what has arrived, one block at a time: awaiting main is the receiver's back-pressure. */
  const drain = async (transfer: Incoming): Promise<void> => {
    if (transfer.writing) return
    transfer.writing = true
    try {
      while (transfer.pending.length > 0 && isLive(transfer)) {
        const parts: Uint8Array<ArrayBuffer>[] = []
        let total = 0
        while (transfer.pending.length > 0 && total + transfer.pending[0]!.byteLength <= FILE_IPC_BLOCK_BYTES) {
          const part = transfer.pending.shift()!
          parts.push(part)
          total += part.byteLength
        }
        const result = await bridge.invoke('files:write', { id: transfer.id, data: concat(parts, total) })
        if (!isLive(transfer)) return
        if (!result.ok) return finish(transfer, 'failed', result.error, true)
        transfer.received = result.received
        if (transfer.received - transfer.lastAck >= FILE_ACK_INTERVAL_BYTES || transfer.received === transfer.size) sendAck(transfer)
        if (transfer.received === transfer.size && transfer.status === 'active') {
          transfer.status = 'verifying'
          changed()
        } else changed('progress')
      }
    } finally {
      transfer.writing = false
    }
    maybeFinish(transfer)
  }

  const onOffer = async (message: FileOffer): Promise<void> => {
    const reject = (reason: FileRejectReason): void => void options.sendControl({ t: 'file-reject', id: message.id, reason })
    // Ids belong to their allocator and only grow: anything else cannot be a new offer of the peer.
    if (transferIdOwner(message.id) !== peerRole || message.id <= lastPeerId) return reject('unexpected')
    lastPeerId = message.id
    let transfer: Incoming | undefined
    if (role === 'viewer') {
      // The host offers a file only as the answer to one of this viewer's `fs-get` requests.
      transfer = list.find((candidate): candidate is Incoming => candidate.dir === 'in' && candidate.status === 'queued' && candidate.reqId !== null && candidate.reqId === message.reqId)
      if (!transfer) return reject('unexpected')
      if (transfer.timer) clearTimeout(transfer.timer)
      transfer.timer = null
      transfer.reqId = null
      transfer.id = message.id
      // The host answers with the file this viewer asked for: it may not swap the type under the same request.
      if (fileExtension(message.name) !== fileExtension(transfer.name)) {
        reject('unexpected')
        finish(transfer, 'failed', 'unexpected', false)
        return
      }
      transfer.name = message.name
      transfer.size = message.size
    }
    const refuse = (reason: FileRejectReason): void => {
      reject(reason)
      if (transfer) finish(transfer, 'failed', reason, false)
    }
    if (!options.allowed()) return refuse('not-permitted')
    if (incoming.size >= FILE_MAX_CONCURRENT) return refuse('busy')
    if (!transfer) {
      transfer = {
        dir: 'in', key: newKey(), id: message.id, name: message.name, size: message.size, status: 'queued', error: null, channel: null,
        path: '', reqId: null, arrived: 0, received: 0, lastAck: 0, pending: [], writing: false, finishing: false, handle: false, doneHash: null, savedName: null, timer: null
      }
      list.push(transfer)
    }
    const accepted = transfer
    incoming.set(message.id, accepted)
    changed()
    let opened: FileOpenWriteResult
    try {
      opened = await bridge.invoke('files:openWrite', { id: message.id, name: message.name, size: message.size })
    } catch {
      opened = { ok: false, reason: 'io-error' }
    }
    if (!isLive(accepted)) {
      // Cancelled while main was creating the file.
      if (opened.ok) bridge.send('files:abort', { id: message.id })
      return
    }
    if (!opened.ok) return refuse(opened.reason)
    accepted.handle = true
    accepted.status = 'active'
    accepted.timer = setTimeout(() => {
      accepted.timer = null
      if (!accepted.channel) finish(accepted, 'failed', 'timeout', true)
    }, FILE_CHANNEL_OPEN_TIMEOUT_MS)
    if (!options.sendControl({ t: 'file-accept', id: message.id })) return finish(accepted, 'failed', 'interrupted', false)
    changed()
  }

  const attach = (transfer: Incoming, channel: RTCDataChannel): void => {
    transfer.channel = channel
    if (transfer.timer) clearTimeout(transfer.timer)
    transfer.timer = null
    channel.binaryType = 'arraybuffer'
    channel.onmessage = (event: MessageEvent) => {
      if (!isLive(transfer)) return
      const data: unknown = event.data
      // Only binary frames of at most FILE_CHUNK_BYTES, and never more than the announced size.
      if (!(data instanceof ArrayBuffer) || data.byteLength === 0 || data.byteLength > FILE_CHUNK_BYTES) return finish(transfer, 'failed', 'io-error', true)
      transfer.arrived += data.byteLength
      if (transfer.arrived > transfer.size) return finish(transfer, 'failed', 'size-mismatch', true)
      // A sender that respects the acknowledgement window never gets this far ahead of the disk.
      if (transfer.arrived - transfer.received > FILE_ACK_WINDOW_BYTES + FILE_ACK_INTERVAL_BYTES) return finish(transfer, 'failed', 'io-error', true)
      transfer.pending.push(new Uint8Array(data))
      void drain(transfer).catch(() => finish(transfer, 'failed', 'io-error', true))
    }
    channel.onclose = () => {
      if (transfer.channel !== channel) return
      transfer.channel = null
      // Complete data may still be waiting for `file-done` or the hash check; anything less has failed.
      if (isLive(transfer) && transfer.arrived < transfer.size) finish(transfer, 'failed', 'interrupted', false)
    }
  }

  // ───────────────────────────── public ─────────────────────────────

  const view = (transfer: Transfer): TransferView => ({
    key: transfer.key,
    direction: (transfer.dir === 'out') === (role === 'viewer') ? 'upload' : 'download',
    name: transfer.name,
    size: transfer.size,
    transferred: Math.min(transfer.size, transfer.dir === 'out' ? Math.max(transfer.acked, transfer.sent - (transfer.channel?.bufferedAmount ?? 0)) : transfer.received),
    status: transfer.status,
    error: transfer.error,
    savedName: transfer.dir === 'in' ? transfer.savedName : null,
    showInFolderId: transfer.dir === 'in' && transfer.status === 'done' ? transfer.id : null
  })

  const request = (transfer: Incoming): void => {
    const reqId = options.nextReqId?.()
    if (reqId === undefined || !options.allowed()) return finish(transfer, 'failed', reqId === undefined ? 'interrupted' : 'not-permitted', false)
    transfer.reqId = reqId
    transfer.timer = setTimeout(() => {
      transfer.timer = null
      if (transfer.status === 'queued') finish(transfer, 'failed', 'timeout', false)
    }, FS_REQUEST_TIMEOUT_MS)
    if (!options.sendControl({ t: 'fs-get', reqId, path: transfer.path })) finish(transfer, 'failed', 'interrupted', false)
  }

  return {
    get busy() {
      return list.filter(isLive).length
    },

    send(file, reqId) {
      const transfer: Outgoing = {
        dir: 'out', key: newKey(), id: 0, name: file.name, size: file.size, status: 'queued', error: null, channel: null,
        path: file.path, reqId, sent: 0, acked: 0, handle: false, wake: null
      }
      list.push(transfer)
      if (list.filter((other) => other.dir === 'out' && other.status === 'queued').length > FILE_MAX_QUEUED) {
        if (reqId !== undefined) options.onRequestFailed?.(reqId, 'busy')
        finish(transfer, 'failed', 'busy', false)
      } else {
        changed()
        startQueued()
      }
      return transfer.key
    },

    download(path, name) {
      const transfer: Incoming = {
        dir: 'in', key: newKey(), id: 0, name, size: 0, status: 'queued', error: null, channel: null,
        path, reqId: null, arrived: 0, received: 0, lastAck: 0, pending: [], writing: false, finishing: false, handle: false, doneHash: null, savedName: null, timer: null
      }
      list.push(transfer)
      changed()
      request(transfer)
      return transfer.key
    },

    failRequest(reqId, error) {
      const transfer = list.find((candidate): candidate is Incoming => candidate.dir === 'in' && candidate.status === 'queued' && candidate.reqId === reqId)
      if (!transfer) return false
      finish(transfer, 'failed', fsErrorToTransferError(error), false)
      return true
    },

    onControl(message) {
      switch (message.t) {
        case 'file-offer':
          void onOffer(message)
          return
        case 'file-accept': {
          const transfer = outgoing.get(message.id)
          if (transfer && transfer.status === 'offered' && !transfer.channel) onAccepted(transfer)
          return
        }
        case 'file-reject': {
          const transfer = outgoing.get(message.id)
          if (transfer && transfer.status === 'offered' && !transfer.channel) finish(transfer, 'failed', message.reason, false)
          return
        }
        case 'file-done': {
          const transfer = incoming.get(message.id)
          if (!transfer || transfer.status === 'queued' || transfer.doneHash !== null) return
          transfer.doneHash = message.sha256
          maybeFinish(transfer)
          return
        }
        case 'file-result': {
          const transfer = outgoing.get(message.id)
          if (!transfer || transfer.status === 'queued' || transfer.status === 'offered') return
          // `ok` only counts once this side has sent everything and said so.
          if (message.ok && transfer.status === 'verifying') finish(transfer, 'done', null, false)
          else finish(transfer, 'failed', message.ok ? 'io-error' : (message.error ?? 'io-error'), false)
          return
        }
        case 'file-cancel': {
          const transfer = transferIdOwner(message.id) === role ? outgoing.get(message.id) : incoming.get(message.id)
          if (transfer) finish(transfer, 'cancelled', null, false)
          return
        }
      }
    },

    onChannel(channel) {
      const id = parseFileChannelLabel(channel.label)
      // S1: only a channel for a transfer the peer allocated and this side accepted.
      if (id === null || transferIdOwner(id) !== peerRole) return false
      const transfer = incoming.get(id)
      if (!transfer || transfer.status !== 'active' || transfer.channel || transfer.arrived > 0) return false
      attach(transfer, channel)
      return true
    },

    cancel(key) {
      const transfer = list.find((candidate) => candidate.key === key)
      if (transfer && isLive(transfer)) finish(transfer, 'cancelled', null, true)
    },

    retry(key) {
      const index = list.findIndex((candidate) => candidate.key === key)
      const old = list[index]
      if (!old || isLive(old) || old.status === 'done' || old.path === '') return
      if (old.dir === 'out') {
        const again: Outgoing = { ...old, id: 0, status: 'queued', error: null, channel: null, sent: 0, acked: 0, handle: false, wake: null }
        list[index] = again
        changed()
        startQueued()
      } else {
        const again: Incoming = {
          ...old, id: 0, size: 0, status: 'queued', error: null, channel: null, reqId: null, arrived: 0, received: 0, lastAck: 0,
          pending: [], writing: false, finishing: false, handle: false, doneHash: null, savedName: null, timer: null
        }
        list[index] = again
        changed()
        request(again)
      }
    },

    cancelAll(error, notify) {
      for (const transfer of [...list]) if (isLive(transfer)) finish(transfer, 'failed', error, notify)
    },

    views: () => list.map(view)
  }
}

/** Lower-case extension of a file name, without the dot; '' when it has none. */
function fileExtension(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot <= 0 ? '' : name.slice(dot + 1).toLowerCase()
}
