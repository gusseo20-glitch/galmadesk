/**
 * The viewer side of one attempt: answers the host's offers (the first one and ICE restarts),
 * verifies the certificate through main, exchanges `hello`s and then carries everything of the
 * session: video, input, display and quality requests, clipboard, chat, file transfers and the
 * remote file browser (types.ts is the contract with the viewer UI).
 *
 * What the host allows is mirrored here so that the UI can say so; the host enforces it.
 */
import {
  CONTROL_MAX_FRAME_BYTES,
  CONTROL_MAX_VIOLATIONS,
  FIRST_FRAME_TIMEOUT_MS,
  FS_REQUEST_TIMEOUT_MS,
  HEARTBEAT_INTERVAL_MS,
  HELLO_TIMEOUT_MS,
  INPUT_MAX_FRAME_BYTES,
  PROTOCOL_VERSION,
  STATS_INTERVAL_MS
} from '@shared/constants'
import { createEmitter } from '@shared/emitter'
import type { SessionCommand } from '@shared/ipc'
import {
  CAPABILITY,
  HostControlMessageSchema,
  type EndReason,
  type FsErrorCode,
  type IceCandidate,
  type KeyboardLayout,
  type Permissions,
  type ViewerControlMessage
} from '@shared/protocol'
import { createChatLog } from './chat-log'
import { createClipboardLink } from './clipboard-link'
import { HELD_FRAMES_MAX, applyCodecOrder, candidateToWire, parseFrame, peerConnectionConfig, remoteCertificateFingerprint, sendJson } from './common'
import { createTransferEngine } from './file-transfer'
import { createListingCollector } from './fs-pages'
import { readKeyboardLayout } from './keyboard-layout'
import { bitrateKbps, codecName, framesPerSecond, routeOf, type StatsSample } from './quality'
import type { ConnectionStats, RemoteDirResult, RemoteHost, ViewerConnection, ViewerConnectionEvents, ViewerConnectionOptions, ViewerConnectionState } from './types'

const NO_PERMISSIONS: Permissions = { control: false, clipboard: false, files: false }
const FIRST_FRAME_POLL_MS = 200
/** Progress of transfers reaches the UI at most this often. */
const TRANSFER_PROGRESS_MS = 250
/** After a display switch the picture counts as fresh at the latest after this long. */
const DISPLAY_SWITCH_MAX_MS = 2_000
/** Directory listings in flight at once. */
const MAX_LISTINGS = 4

interface PendingListing {
  collector: ReturnType<typeof createListingCollector>
  resolve(result: RemoteDirResult): void
  timer: ReturnType<typeof setTimeout>
}

export function createViewerConnection(options: ViewerConnectionOptions): ViewerConnection {
  const { bridge, sessionId } = options
  const emitter = createEmitter<ViewerConnectionEvents>()
  let state: ViewerConnectionState = { status: 'idle', hasVideo: false, closed: null }
  let pc: RTCPeerConnection | null = null
  let stream: MediaStream | null = null
  let control: RTCDataChannel | null = null
  let input: RTCDataChannel | null = null
  let remote: RemoteHost | null = null
  let permissions: Permissions = { ...NO_PERMISSIONS }
  let localKeyboardLayout: KeyboardLayout | null = null
  let stats: ConnectionStats | null = null
  let started = false
  let verified = false
  const heldFrames: unknown[] = []
  let verifying = false
  let helloSent = false
  let wasConnected = false
  /** Local candidates are relayed during the first negotiation and after every offer until ICE is up again. */
  let gathering = true
  let violations = 0
  let pingCount = 0
  let reqCounter = 0
  let remoteSet = false
  let clipboardSync = true
  const pendingCandidates: (IceCandidate | null)[] = []
  const pendingDescriptions: { type: 'offer' | 'answer'; sdp: string }[] = []
  const subscriptions: (() => void)[] = []
  const timers = new Set<ReturnType<typeof setInterval>>()
  const timeouts = new Set<ReturnType<typeof setTimeout>>()
  let helloTimer: ReturnType<typeof setTimeout> | null = null
  let firstFrameTimer: ReturnType<typeof setInterval> | null = null
  let previousSample: StatsSample | null = null
  /** Frames decoded so far; a display switch waits for this to move before the picture counts again. */
  let framesSeen = 0
  let framesAtSwitch: number | null = null
  const listings = new Map<number, PendingListing>()
  let transferTimer: ReturnType<typeof setTimeout> | null = null

  const setState = (patch: Partial<ViewerConnectionState>): void => {
    state = { ...state, ...patch }
    emitter.emit('state', state)
  }
  const isClosed = (): boolean => state.status === 'closed'
  const isOpen = (): boolean => state.status === 'open'
  const sendControl = (message: ViewerControlMessage): boolean => sendJson(control, message)
  const later = (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
    const timer = setTimeout(() => {
      timeouts.delete(timer)
      fn()
    }, ms)
    timeouts.add(timer)
    return timer
  }

  // ── features on the control channel ──

  const clipboard = createClipboardLink({
    allowed: () => isOpen() && clipboardSync && permissions.clipboard,
    send: sendControl,
    // main writes it to the local clipboard (and remembers it, so it is not sent back).
    deliver: (text) => bridge.send('session:clipboard', { text })
  })
  const chat = createChatLog('v')

  const emitTransfers = (): void => {
    if (transferTimer) clearTimeout(transferTimer)
    transferTimer = null
    emitter.emit('transfers', transfers.views())
  }
  const transfers = createTransferEngine({
    role: 'viewer',
    bridge,
    allowed: () => isOpen() && permissions.files,
    sendControl,
    nextReqId: () => (reqCounter = (reqCounter + 1) >>> 0),
    openChannel: (label) => {
      try {
        return pc ? pc.createDataChannel(label, { ordered: true }) : null
      } catch {
        return null
      }
    },
    onChange: (kind) => {
      if (kind === 'status') emitTransfers()
      else transferTimer ??= setTimeout(emitTransfers, TRANSFER_PROGRESS_MS)
    }
  })

  const settleListing = (reqId: number, result: RemoteDirResult): void => {
    const pending = listings.get(reqId)
    if (!pending) return
    listings.delete(reqId)
    clearTimeout(pending.timer)
    pending.resolve(result)
  }
  const listingTimeout = (reqId: number): ReturnType<typeof setTimeout> => setTimeout(() => settleListing(reqId, { ok: false, error: 'timeout' }), FS_REQUEST_TIMEOUT_MS)

  // ── life cycle ──

  const teardown = (closed: NonNullable<ViewerConnectionState['closed']>): void => {
    if (isClosed()) return
    for (const off of subscriptions.splice(0)) off()
    for (const timer of timers) clearInterval(timer)
    timers.clear()
    for (const timer of timeouts) clearTimeout(timer)
    timeouts.clear()
    if (helloTimer) clearTimeout(helloTimer)
    try {
      pc?.close()
    } catch {
      // already closed
    }
    pc = null
    control = null
    input = null
    clipboard.reset()
    setState({ status: 'closed', closed })
    // After the state change: the engine's gate is shut, main's handles are dropped, the UI learns why.
    transfers.cancelAll('interrupted', false)
    for (const reqId of [...listings.keys()]) settleListing(reqId, { ok: false, error: 'closed' })
  }

  /** This side cannot go on: main ends the session (and answers with `session:command{end}`). */
  const fail = (reason: EndReason, detail: string): void => {
    if (isClosed()) return
    bridge.send('rtc:status', { state: 'failed', reason, detail: detail.slice(0, 300) })
  }

  const violation = (): void => {
    if (++violations < CONTROL_MAX_VIOLATIONS) return
    sendControl({ t: 'bye', reason: 'protocol-error' })
    fail('protocol-error', 'too many invalid frames')
  }

  const maySendInput = (): boolean =>
    isOpen() && !options.viewOnly && permissions.control && !!remote && remote.capabilities.includes(CAPABILITY.input) && input?.readyState === 'open'

  const setPermissions = (next: Permissions): void => {
    const previous = permissions
    permissions = { ...next }
    bridge.send('viewer:permissions', { permissions })
    if (previous.clipboard && !permissions.clipboard) clipboard.reset()
    // The host cancels its side and says so; this covers what it does not know about (queued files).
    if (previous.files && !permissions.files) transfers.cancelAll('not-permitted', false)
    emitter.emit('permissions', permissions, previous)
  }

  const becomeOpen = (): void => {
    if (helloTimer) clearTimeout(helloTimer)
    helloTimer = null
    setState({ status: 'open' })
    sendControl({ t: 'quality', preset: options.prefs.quality, fps: options.prefs.fps })
    const ping = setInterval(() => {
      if (isOpen()) sendControl({ t: 'ping', n: (pingCount = (pingCount + 1) >>> 0) })
    }, HEARTBEAT_INTERVAL_MS)
    timers.add(ping)
    firstFrameTimer = setInterval(() => void sampleStats(true), FIRST_FRAME_POLL_MS)
    timers.add(firstFrameTimer)
    timers.add(setInterval(() => void sampleStats(false), STATS_INTERVAL_MS))
    // First-frame watchdog: a session without a picture is ended with a named cause.
    later(() => {
      if (!state.hasVideo && framesSeen === 0) fail('capture-failed', `no video frame within ${FIRST_FRAME_TIMEOUT_MS} ms`)
    }, FIRST_FRAME_TIMEOUT_MS)
  }

  const stopFirstFramePoll = (): void => {
    if (!firstFrameTimer) return
    clearInterval(firstFrameTimer)
    timers.delete(firstFrameTimer)
    firstFrameTimer = null
  }

  /** Receiver statistics: the first decoded frame (`hasVideo`) and the numbers of the info panel. */
  const sampleStats = async (onlyFirstFrame: boolean): Promise<void> => {
    const connection = pc
    if (!connection || isClosed()) return
    let report: RTCStatsReport
    try {
      report = await connection.getStats()
    } catch {
      return
    }
    if (isClosed()) return
    const byId = new Map<string, Record<string, unknown>>()
    report.forEach((entry: Record<string, unknown> & { id: string }) => byId.set(entry.id, entry))
    let inbound: Record<string, unknown> | null = null
    let pair: Record<string, unknown> | null = null
    let transport: Record<string, unknown> | null = null
    for (const entry of byId.values()) {
      if (entry['type'] === 'inbound-rtp' && entry['kind'] === 'video') inbound = entry
      if (entry['type'] === 'transport') transport = entry
      if (entry['type'] === 'candidate-pair' && entry['nominated'] === true && entry['state'] === 'succeeded') pair ??= entry
    }
    // The pair the transport really uses wins over any other nominated pair (after an ICE restart there may be several).
    const selectedId = transport?.['selectedCandidatePairId']
    if (typeof selectedId === 'string' && byId.has(selectedId)) pair = byId.get(selectedId)!
    const number = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null)
    const framesDecoded = number(inbound?.['framesDecoded']) ?? 0
    framesSeen = framesDecoded
    if (!state.hasVideo && framesDecoded > 0 && (framesAtSwitch === null || framesDecoded > framesAtSwitch)) {
      framesAtSwitch = null
      stopFirstFramePoll()
      setState({ hasVideo: true })
    }
    if (onlyFirstFrame) return
    const sample: StatsSample = { at: performance.now(), bytes: number(inbound?.['bytesReceived']) ?? 0, frames: framesDecoded }
    const codec = inbound && typeof inbound['codecId'] === 'string' ? byId.get(inbound['codecId']) : undefined
    const candidateType = (id: unknown): unknown => (typeof id === 'string' ? byId.get(id)?.['candidateType'] : undefined)
    const rtt = number(pair?.['currentRoundTripTime'])
    stats = {
      route: pair ? routeOf(candidateType(pair['localCandidateId']), candidateType(pair['remoteCandidateId'])) : null,
      rttMs: rtt === null ? null : Math.round(rtt * 1000),
      width: number(inbound?.['frameWidth']),
      height: number(inbound?.['frameHeight']),
      fps: number(inbound?.['framesPerSecond']) ?? framesPerSecond(previousSample, sample),
      bitrateKbps: bitrateKbps(previousSample, sample),
      codec: codecName(codec?.['mimeType'])
    }
    previousSample = sample
    emitter.emit('stats', stats)
  }

  /** The host captures another display now: the picture counts again once a new frame was decoded. */
  const onDisplaySwitch = (): void => {
    if (!state.hasVideo) return
    framesAtSwitch = framesSeen
    setState({ hasVideo: false })
    if (!firstFrameTimer) {
      firstFrameTimer = setInterval(() => void sampleStats(true), FIRST_FRAME_POLL_MS)
      timers.add(firstFrameTimer)
    }
    later(() => {
      // A still screen may produce no new frame for a while; the track itself was replaced.
      if (state.hasVideo || isClosed() || framesAtSwitch === null) return
      framesAtSwitch = null
      stopFirstFramePoll()
      setState({ hasVideo: true })
    }, DISPLAY_SWITCH_MAX_MS)
  }

  const sendHello = (): void => {
    if (helloSent || !verified || control?.readyState !== 'open') return
    helloSent = true
    sendControl({ t: 'hello', v: PROTOCOL_VERSION, platform: options.platform, keyboardLayout: localKeyboardLayout, capabilities: [] })
  }

  const onFsError = (reqId: number, code: FsErrorCode): void => {
    if (listings.has(reqId)) settleListing(reqId, { ok: false, error: code })
    else transfers.failRequest(reqId, code)
  }

  const onControlMessage = (data: unknown): void => {
    if (isClosed()) return
    if (!verified) {
      // Nothing the host says is processed before its certificate was confirmed by main; the host
      // may finish its own verification first, so its frames wait, unread, until ours passed.
      if (heldFrames.length < HELD_FRAMES_MAX) heldFrames.push(data)
      return
    }
    const parsed = HostControlMessageSchema.safeParse(parseFrame(data, CONTROL_MAX_FRAME_BYTES))
    if (!parsed.success) return violation()
    const message = parsed.data
    if (!remote) {
      if (message.t !== 'hello') return violation()
      remote = { platform: message.platform, displays: message.displays, currentDisplay: message.current, keyboardLayout: message.keyboardLayout, capabilities: message.capabilities }
      setPermissions(message.permissions)
      emitter.emit('remote', remote)
      becomeOpen()
      return
    }
    switch (message.t) {
      case 'hello':
        return violation()
      case 'permissions':
        setPermissions(message.permissions)
        return
      case 'displays': {
        const switched = message.current !== remote.currentDisplay
        remote = { ...remote, displays: message.list, currentDisplay: message.current }
        if (switched) onDisplaySwitch()
        emitter.emit('remote', remote)
        return
      }
      case 'bye':
        bridge.send('rtc:status', { state: 'peer-bye', reason: message.reason })
        teardown({ reason: message.reason, by: 'remote' })
        return
      case 'pong':
        return
      case 'clipboard':
        clipboard.receive(message)
        return
      case 'chat': {
        const line = chat.receive(message)
        if (line) emitter.emit('chat', line)
        return
      }
      case 'fs-list-result': {
        const pending = listings.get(message.reqId)
        if (!pending) return
        const outcome = pending.collector.push(message)
        if (outcome.done) return settleListing(message.reqId, outcome.result)
        // Another page is due: the wait for it starts over.
        clearTimeout(pending.timer)
        pending.timer = listingTimeout(message.reqId)
        return
      }
      case 'fs-error':
        onFsError(message.reqId, message.code)
        return
      case 'file-offer':
      case 'file-accept':
      case 'file-reject':
      case 'file-done':
      case 'file-result':
      case 'file-cancel':
        transfers.onControl(message)
        return
    }
  }

  const verify = async (connection: RTCPeerConnection): Promise<void> => {
    if (verified || verifying || isClosed()) return
    verifying = true
    setState({ status: 'verifying' })
    try {
      const fingerprint = await remoteCertificateFingerprint(connection)
      if (fingerprint === null) return fail('security-error', 'no remote certificate')
      const result = await bridge.invoke('rtc:verify', { fingerprint })
      if (!result.ok || isClosed()) return
      verified = true
      sendHello()
      for (const frame of heldFrames.splice(0)) onControlMessage(frame)
    } catch (error) {
      fail('internal-error', `verify: ${String(error)}`)
    } finally {
      verifying = false
    }
  }

  /** The first offer, and every later one (ICE restart): answered with the same connection. */
  const applyOffer = async (connection: RTCPeerConnection, sdp: string): Promise<void> => {
    try {
      gathering = true
      remoteSet = false
      // The exact verified string, nothing re-serialised.
      await connection.setRemoteDescription({ type: 'offer', sdp })
      remoteSet = true
      for (const candidate of pendingCandidates.splice(0)) await connection.addIceCandidate(candidate ?? undefined).catch(() => {})
      if (options.prefs.codec !== 'auto') {
        for (const transceiver of connection.getTransceivers()) if (transceiver.receiver.track.kind === 'video') applyCodecOrder(transceiver, 'receive', options.prefs.codec)
      }
      const answer = await connection.createAnswer()
      await connection.setLocalDescription(answer)
      const local = connection.localDescription?.sdp
      if (!local) throw new Error('no local description')
      await bridge.invoke('rtc:sendDescription', { type: 'answer', sdp: local })
    } catch (error) {
      fail('protocol-error', `offer: ${String(error)}`)
    }
  }

  const onCommand = (command: SessionCommand): void => {
    if (command.sessionId !== sessionId || isClosed()) return
    if (command.cmd === 'end') {
      sendControl({ t: 'bye', reason: command.reason })
      const closed = { reason: command.reason, by: 'local' as const }
      // Give the frame a moment to leave before the transport closes.
      setTimeout(() => teardown(closed), 100)
    } else if (command.cmd === 'clipboard') {
      // main decided the local clipboard may be shared (window focused, content changed).
      clipboard.sendLocal(command.text)
    }
  }

  const begin = async (): Promise<void> => {
    localKeyboardLayout = await readKeyboardLayout()
    const result = await bridge.invoke('rtc:begin')
    if (isClosed()) return
    if (!result.ok) return teardown({ reason: 'internal-error', by: 'local' })
    const connection = new RTCPeerConnection(peerConnectionConfig(result.config))
    pc = connection
    connection.ondatachannel = (event) => {
      const channel = event.channel
      if (channel.label === 'control' && !control) {
        control = channel
        channel.onmessage = (message) => onControlMessage(message.data)
        channel.onclose = () => {
          if (!isClosed() && control === channel && wasConnected) fail('connection-lost', 'the control channel closed')
        }
        const opened = (): void => {
          helloTimer = setTimeout(() => {
            if (!remote) fail('protocol-error', 'no hello from the host')
          }, HELLO_TIMEOUT_MS)
          sendHello()
        }
        if (channel.readyState === 'open') opened()
        else channel.onopen = opened
      } else if (channel.label === 'input' && !input) {
        input = channel
      } else if (!isOpen() || !transfers.onChannel(channel)) {
        // Not the file channel of a download this side accepted.
        channel.close()
      }
    }
    connection.ontrack = (event) => {
      if (event.track.kind !== 'video') return
      stream = event.streams[0] ?? new MediaStream([event.track])
      try {
        // Lowest latency the jitter buffer allows.
        ;(event.receiver as RTCRtpReceiver & { jitterBufferTarget?: number | null }).jitterBufferTarget = 0
      } catch {
        // not supported: default buffering
      }
      emitter.emit('stream', stream)
    }
    connection.onicecandidate = (event) => {
      if (isClosed() || !gathering) return
      bridge.send('rtc:candidate', { candidate: event.candidate ? candidateToWire(event.candidate) : null })
    }
    connection.onconnectionstatechange = () => {
      if (isClosed()) return
      const current = connection.connectionState
      if (current === 'connected') {
        gathering = false
        if (!wasConnected) {
          wasConnected = true
          void verify(connection)
        } else if (state.status === 'reconnecting') {
          setState({ status: 'open' })
          bridge.send('rtc:status', { state: 'recovered' })
        }
      } else if ((current === 'disconnected' || current === 'failed') && state.status === 'open') {
        // Nothing is sent meanwhile; the host makes the ICE restart offer and this side answers it.
        setState({ status: 'reconnecting' })
        bridge.send('rtc:status', { state: 'reconnecting' })
      }
    }
    for (const description of pendingDescriptions.splice(0)) await applyOffer(connection, description.sdp)
  }

  return {
    on: emitter.on,
    once: emitter.once,
    off: emitter.off,
    get state() {
      return state
    },
    get stream() {
      return stream
    },
    get remote() {
      return remote
    },
    get permissions() {
      return permissions
    },
    get localKeyboardLayout() {
      return localKeyboardLayout
    },
    get chat() {
      return chat.messages
    },
    get transfers() {
      return transfers.views()
    },
    get stats() {
      return stats
    },

    start() {
      if (started) return
      started = true
      setState({ status: 'negotiating' })
      // Subscribed before `rtc:begin`: main releases what it queued right after answering it.
      subscriptions.push(
        bridge.on('session:command', onCommand),
        bridge.on('rtc:description', (description) => {
          if (description.sessionId !== sessionId || isClosed() || description.type !== 'offer') return
          if (pc) void applyOffer(pc, description.sdp)
          else pendingDescriptions.push(description)
        }),
        bridge.on('rtc:candidate', (event) => {
          if (event.sessionId !== sessionId || isClosed()) return
          if (pc && remoteSet) void pc.addIceCandidate(event.candidate ?? undefined).catch(() => {})
          else pendingCandidates.push(event.candidate)
        })
      )
      begin().catch((error: unknown) => fail('internal-error', `viewer connection: ${String(error)}`))
    },

    sendInput(message) {
      if (maySendInput()) sendJson(input, message, INPUT_MAX_FRAME_BYTES)
    },
    releaseAll() {
      if (maySendInput()) sendJson(input, { t: 'r' }, INPUT_MAX_FRAME_BYTES)
    },
    selectDisplay(id) {
      if (isOpen()) sendControl({ t: 'select-display', id })
    },
    setQuality(preset, fps) {
      if (isOpen()) sendControl({ t: 'quality', preset, fps })
    },
    setKeyboardMode(mode) {
      if (isOpen()) sendControl({ t: 'keyboard-mode', mode })
    },
    sendAction(name) {
      const token = name === 'ctrl-alt-del' ? CAPABILITY.actionCtrlAltDel : CAPABILITY.actionLock
      if (isOpen() && permissions.control && !options.viewOnly && remote?.capabilities.includes(token)) sendControl({ t: 'action', name })
    },
    setClipboardSync(enabled) {
      clipboardSync = enabled
      if (!enabled) clipboard.reset()
    },
    sendChat(text) {
      if (!isOpen()) return null
      const line = chat.compose(text, Date.now())
      if (!line) return null
      if (!sendControl(line.wire)) {
        chat.retract(line.message.id)
        return null
      }
      emitter.emit('chat', line.message)
      return line.message
    },

    sendFiles(files) {
      if (isClosed()) return
      for (const file of files) transfers.send({ path: file.path, name: file.name, size: file.size })
    },
    listRemoteDir(path) {
      if (!isOpen()) return Promise.resolve({ ok: false, error: 'closed' })
      if (!permissions.files) return Promise.resolve({ ok: false, error: 'not-permitted' })
      if (listings.size >= MAX_LISTINGS) return Promise.resolve({ ok: false, error: 'busy' })
      const reqId = (reqCounter = (reqCounter + 1) >>> 0)
      return new Promise<RemoteDirResult>((resolve) => {
        listings.set(reqId, { collector: createListingCollector(), resolve, timer: listingTimeout(reqId) })
        if (!sendControl({ t: 'fs-list', reqId, path })) settleListing(reqId, { ok: false, error: 'closed' })
      })
    },
    downloadRemoteFile(path, name) {
      if (!isClosed()) transfers.download(path, name)
    },
    cancelTransfer(key) {
      transfers.cancel(key)
    },
    retryTransfer(key) {
      if (!isClosed()) transfers.retry(key)
    },

    close(reason = 'hangup') {
      if (isClosed()) return
      sendControl({ t: 'bye', reason })
      teardown({ reason, by: 'local' })
    }
  }
}
