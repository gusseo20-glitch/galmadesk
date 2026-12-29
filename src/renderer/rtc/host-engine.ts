/**
 * The host engine: runs in the hidden `host` window of one host session. It captures the screen,
 * owns the RTCPeerConnection (always the offerer) and bridges the data channels to main
 * (PROTOCOL.md 2.5, 3, 4; ARCHITECTURE.md 7).
 *
 * Nothing the viewer sends is acted on before main confirmed the certificate (`rtc:verify`) and the
 * viewer's `hello` arrived. After that this page is only a courier: input, actions, clipboard text,
 * chat lines and file bytes go to main, which applies every permission check itself. The checks made
 * here (for example refusing `fs-list` without the `files` permission) only save a round trip.
 */
import {
  CONTROL_MAX_FRAME_BYTES,
  CONTROL_MAX_VIOLATIONS,
  HEARTBEAT_TIMEOUT_MS,
  HELLO_TIMEOUT_MS,
  INPUT_BATCH_MAX,
  INPUT_MAX_FRAME_BYTES,
  PROTOCOL_VERSION
} from '@shared/constants'
import type { HostInit, SessionCommand } from '@shared/ipc'
import {
  InputMessageSchema,
  ViewerControlMessageSchema,
  type DisplayInfo,
  type EndReason,
  type Fps,
  type HostControlMessage,
  type IceCandidate,
  type InputMessage,
  type Permissions,
  type QualityPreset
} from '@shared/protocol'
import { createChatLog } from './chat-log'
import { createClipboardLink } from './clipboard-link'
import { HELD_FRAMES_MAX, applyCodecOrder, candidateToWire, parseFrame, peerConnectionConfig, remoteCertificateFingerprint, sendJson } from './common'
import { createTransferEngine } from './file-transfer'
import { listingPages } from './fs-pages'
import { readKeyboardLayout } from './keyboard-layout'
import { senderSettings } from './quality'
import type { RtcBridge } from './types'

/** ICE `disconnected` for this long without recovering by itself: the host makes a restart offer. */
export const ICE_RESTART_AFTER_MS = 2_000
/** A restart that did not bring the connection back is repeated after this long. */
export const ICE_RESTART_RETRY_MS = 8_000
/** `fs-list` requests served at the same time; more are answered with `busy`. */
const MAX_LISTINGS = 4
/** Times a capture track may end by itself within one session before the session is given up. */
const MAX_TRACK_LOSSES = 5

export function startHostEngine(bridge: RtcBridge): void {
  let init: HostInit | null = null
  let pc: RTCPeerConnection | null = null
  let stream: MediaStream | null = null
  let sender: RTCRtpSender | null = null
  let control: RTCDataChannel | null = null
  let input: RTCDataChannel | null = null
  let closed = false
  /** `rtc:verify` answered ok: the viewer's certificate is the one of the signed description. */
  let verified = false
  const heldFrames: unknown[] = []
  let verifying = false
  let helloSent = false
  let helloPending = false
  let helloReceived = false
  let wasConnected = false
  let lost = false
  let violations = 0
  let permissions: Permissions = { control: false, clipboard: false, files: false }
  let displays: DisplayInfo[] = []
  /** The display main has selected for this session. */
  let currentDisplay = ''
  /** What the current track shows (`captureKey()` at the time it was captured); '' = nothing usable. */
  let captured = ''
  let quality: { preset: QualityPreset; fps: Fps } = { preset: 'auto', fps: 30 }
  let helloTimer: ReturnType<typeof setTimeout> | null = null
  let heartbeatTimer: ReturnType<typeof setTimeout> | null = null
  let restartTimer: ReturnType<typeof setTimeout> | null = null
  /** An offer left and its answer has not been applied yet: no second offer may overtake it. */
  let offerPending = false
  let batch: InputMessage[] = []
  let batchScheduled = false
  const pendingDescriptions: { type: 'offer' | 'answer'; sdp: string }[] = []
  const pendingCandidates: (IceCandidate | null)[] = []
  let remoteSet = false
  let listings = 0
  /** Capture changes run one after the other. */
  let captureQueue: Promise<void> = Promise.resolve()

  const sendControl = (message: HostControlMessage): boolean => sendJson(control, message)
  /** Both hellos exchanged over a verified transport. */
  const ready = (): boolean => !closed && verified && helloSent && helloReceived

  const clipboard = createClipboardLink({
    allowed: () => ready() && permissions.clipboard,
    send: sendControl,
    // main applies it only if the session still has the permission.
    deliver: (text) => bridge.send('session:clipboard', { text })
  })
  const chat = createChatLog('h')
  const transfers = createTransferEngine({
    role: 'host',
    bridge,
    allowed: () => ready() && permissions.files,
    // `fs-get` is a viewer message: a host never asks for a file.
    sendControl: (message) => message.t !== 'fs-get' && sendControl(message),
    openChannel: (label) => {
      try {
        return pc ? pc.createDataChannel(label, { ordered: true }) : null
      } catch {
        return null
      }
    },
    onRequestFailed: (reqId, code) => void sendControl({ t: 'fs-error', reqId, code })
  })

  const shutdown = (): void => {
    if (closed) return
    closed = true
    if (helloTimer) clearTimeout(helloTimer)
    if (heartbeatTimer) clearTimeout(heartbeatTimer)
    if (restartTimer) clearTimeout(restartTimer)
    // Drops the file handles in main (a partial download is deleted).
    transfers.cancelAll('interrupted', false)
    for (const track of stream?.getTracks() ?? []) track.stop()
    stream = null
    try {
      pc?.close()
    } catch {
      // already closed
    }
    pc = null
  }

  /** The engine cannot go on: main ends the session and tells the peer. */
  const fail = (reason: EndReason, detail: string): void => {
    if (closed) return
    bridge.send('rtc:status', { state: 'failed', reason, detail: detail.slice(0, 300) })
  }

  const violation = (): void => {
    if (++violations < CONTROL_MAX_VIOLATIONS) return
    sendControl({ t: 'bye', reason: 'protocol-error' })
    fail('protocol-error', 'too many invalid frames')
  }

  // ── input: collected per task and handed to main as one batch ──
  const flushInput = (): void => {
    batchScheduled = false
    const messages = batch
    batch = []
    for (let i = 0; i < messages.length; i += INPUT_BATCH_MAX) bridge.send('host:input', messages.slice(i, i + INPUT_BATCH_MAX))
  }
  const queueInput = (message: InputMessage): void => {
    // Consecutive moves collapse into the last one.
    const last = batch[batch.length - 1]
    if (message.t === 'm' && last && last.t === 'm') batch[batch.length - 1] = message
    else batch.push(message)
    if (!batchScheduled) {
      batchScheduled = true
      setTimeout(flushInput, 0)
    }
  }
  const releaseAll = (): void => {
    if (!closed) queueInput({ t: 'r' })
  }

  /** No `ping` for HEARTBEAT_TIMEOUT_MS: everything the session holds is released (PROTOCOL.md 3.2). */
  const armHeartbeat = (): void => {
    if (heartbeatTimer) clearTimeout(heartbeatTimer)
    heartbeatTimer = setTimeout(() => {
      heartbeatTimer = null
      releaseAll()
    }, HEARTBEAT_TIMEOUT_MS)
  }

  // ── media ──

  /** Applies the preset the viewer asked for to the current track; `maxBitrate` is always explicit. */
  const applyQuality = async (): Promise<void> => {
    if (!sender) return
    const track = sender.track
    const settings = senderSettings(quality.preset, quality.fps, track?.getSettings().width ?? 0)
    if (track) track.contentHint = settings.contentHint
    const parameters = sender.getParameters()
    const encoding = parameters.encodings[0]
    if (!encoding) return
    encoding.maxBitrate = settings.maxBitrate
    encoding.maxFramerate = settings.maxFramerate
    encoding.scaleResolutionDownBy = settings.scaleResolutionDownBy
    parameters.degradationPreference = settings.degradationPreference
    try {
      await sender.setParameters(parameters)
    } catch {
      // The previous parameters stay in force.
    }
  }

  /** Identifies what a capture shows: the selected display and its frame size (a resolution change needs a new capture). */
  const captureKey = (): string => {
    const display = displays.find((candidate) => candidate.id === currentDisplay)
    return display ? `${display.id}:${display.width}x${display.height}` : currentDisplay
  }

  /** main's display-media handler picks the source (the session's selected display); this page never sees a list. */
  const captureTrack = async (): Promise<{ stream: MediaStream; track: MediaStreamTrack }> => {
    const captured = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 30, max: 60 } }, audio: false })
    const track = captured.getVideoTracks()[0]
    if (!track) {
      for (const other of captured.getTracks()) other.stop()
      throw new Error('no video track')
    }
    return { stream: captured, track }
  }

  let trackLosses = 0
  const watchTrack = (track: MediaStreamTrack): void => {
    track.addEventListener('ended', () => {
      // The display went away (or the capture died): capture what main selects now.
      if (closed || sender?.track !== track) return
      if (++trackLosses > MAX_TRACK_LOSSES) return fail('capture-failed', 'the capture track keeps ending')
      captured = ''
      enqueueCapture(true)
    })
  }

  /**
   * Makes the track show `currentDisplay`: a new capture replaces the track of the existing sender,
   * without renegotiation (PROTOCOL.md section 4).
   */
  const ensureCapture = async (fatal: boolean): Promise<void> => {
    if (closed || !sender || captured === captureKey()) return
    const target = captureKey()
    let next: { stream: MediaStream; track: MediaStreamTrack }
    try {
      next = await captureTrack()
    } catch (error) {
      if (fatal || sender.track?.readyState !== 'live') fail('capture-failed', `getDisplayMedia: ${String(error)}`)
      return
    }
    if (closed || !sender) {
      next.track.stop()
      return
    }
    const previous = stream
    try {
      await sender.replaceTrack(next.track)
    } catch (error) {
      next.track.stop()
      if (fatal) fail('capture-failed', `replaceTrack: ${String(error)}`)
      return
    }
    stream = next.stream
    captured = target
    watchTrack(next.track)
    for (const track of previous?.getTracks() ?? []) track.stop()
    await applyQuality()
  }

  const enqueueCapture = (fatal: boolean, then?: () => void): void => {
    captureQueue = captureQueue
      .then(() => ensureCapture(fatal))
      .catch(() => {})
      .then(() => {
        if (!closed) then?.()
      })
  }

  const announceDisplays = (): void => {
    if (helloSent && displays.length > 0) sendControl({ t: 'displays', list: displays, current: currentDisplay })
  }

  const selectDisplay = async (id: string): Promise<void> => {
    if (id !== currentDisplay && displays.some((display) => display.id === id)) {
      const result = await bridge.invoke('host:selectDisplay', { id }).catch(() => ({ ok: false as const }))
      if (closed) return
      if (result.ok) {
        displays = result.displays
        currentDisplay = result.current
      }
    }
    // Also the answer to an unknown id: the unchanged state.
    enqueueCapture(false, announceDisplays)
  }

  // ── control channel ──

  const sendHello = async (): Promise<void> => {
    if (helloSent || helloPending || !verified || !init || control?.readyState !== 'open') return
    helloPending = true
    const keyboardLayout = await readKeyboardLayout()
    if (closed) return
    // Only now: nothing else (permissions, displays) may leave before the hello itself.
    helloSent = true
    sendControl({ t: 'hello', v: PROTOCOL_VERSION, platform: init.platform, displays, current: currentDisplay, permissions, keyboardLayout, capabilities: init.capabilities })
  }

  const serveListing = (reqId: number, path: string | null): void => {
    if (!permissions.files) return void sendControl({ t: 'fs-error', reqId, code: 'not-permitted' })
    if (listings >= MAX_LISTINGS) return void sendControl({ t: 'fs-error', reqId, code: 'busy' })
    listings++
    bridge
      .invoke('files:list', { path })
      .catch(() => ({ ok: false as const, error: 'io-error' as const }))
      .then((result) => {
        listings--
        if (closed) return
        if (!result.ok) return void sendControl({ t: 'fs-error', reqId, code: result.error })
        for (const page of listingPages(reqId, result)) {
          if (!sendControl(page)) return
        }
      })
  }

  const onControlMessage = (data: unknown): void => {
    if (closed) return
    if (!verified) {
      // The peer may finish its own verification first: its frames wait, unread, until ours passed.
      if (heldFrames.length < HELD_FRAMES_MAX) heldFrames.push(data)
      return
    }
    const parsed = ViewerControlMessageSchema.safeParse(parseFrame(data, CONTROL_MAX_FRAME_BYTES))
    if (!parsed.success) return violation()
    const message = parsed.data
    if (!helloReceived) {
      // Nothing else is processed before the peer's hello.
      if (message.t !== 'hello') return violation()
      helloReceived = true
      if (helloTimer) clearTimeout(helloTimer)
      helloTimer = null
      armHeartbeat()
      return
    }
    switch (message.t) {
      case 'hello':
        return violation()
      case 'ping':
        armHeartbeat()
        sendControl({ t: 'pong', n: message.n })
        return
      case 'bye':
        bridge.send('rtc:status', { state: 'peer-bye', reason: message.reason })
        return
      case 'quality':
        quality = { preset: message.preset, fps: message.fps }
        void applyQuality()
        return
      case 'select-display':
        void selectDisplay(message.id)
        return
      case 'keyboard-mode':
        return // informational
      case 'action':
        // main checks the `control` permission and the capability.
        bridge.send('host:action', { name: message.name })
        return
      case 'clipboard':
        clipboard.receive(message)
        return
      case 'chat': {
        const line = chat.receive(message)
        if (line) bridge.send('host:chat', { id: line.id, text: line.text, ts: line.ts })
        return
      }
      case 'fs-list':
        serveListing(message.reqId, message.path)
        return
      case 'fs-get':
        if (!permissions.files) return void sendControl({ t: 'fs-error', reqId: message.reqId, code: 'not-permitted' })
        // main resolves the path, checks it and returns the name and size that go into the offer.
        transfers.send({ path: message.path, name: '', size: 0 }, message.reqId)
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

  const onInputMessage = (data: unknown): void => {
    if (closed || !verified || !helloReceived) return
    const parsed = InputMessageSchema.safeParse(parseFrame(data, INPUT_MAX_FRAME_BYTES))
    if (!parsed.success) return violation()
    queueInput(parsed.data)
  }

  // ── connection ──

  const verify = async (connection: RTCPeerConnection): Promise<void> => {
    if (verified || verifying || closed) return
    verifying = true
    try {
      const fingerprint = await remoteCertificateFingerprint(connection)
      if (fingerprint === null) return fail('security-error', 'no remote certificate')
      const result = await bridge.invoke('rtc:verify', { fingerprint })
      if (!result.ok || closed) return
      verified = true
      for (const frame of heldFrames.splice(0)) onControlMessage(frame)
      void sendHello()
    } catch (error) {
      fail('internal-error', `verify: ${String(error)}`)
    } finally {
      verifying = false
    }
  }

  const applyRemote = async (connection: RTCPeerConnection, description: { type: 'offer' | 'answer'; sdp: string }): Promise<void> => {
    if (description.type !== 'answer') return
    try {
      // The exact verified string, nothing re-serialised.
      await connection.setRemoteDescription({ type: 'answer', sdp: description.sdp })
      remoteSet = true
      offerPending = false
      for (const candidate of pendingCandidates.splice(0)) await connection.addIceCandidate(candidate ?? undefined).catch(() => {})
    } catch (error) {
      fail('protocol-error', `answer: ${String(error)}`)
    }
  }

  const offer = async (connection: RTCPeerConnection, iceRestart: boolean): Promise<void> => {
    remoteSet = false
    const description = await connection.createOffer(iceRestart ? { iceRestart: true } : {})
    await connection.setLocalDescription(description)
    const sdp = connection.localDescription?.sdp
    if (!sdp) throw new Error('no local description')
    offerPending = true
    await bridge.invoke('rtc:sendDescription', { type: 'offer', sdp })
  }

  const scheduleRestart = (delayMs: number): void => {
    if (restartTimer || closed) return
    restartTimer = setTimeout(() => {
      restartTimer = null
      void restart()
    }, delayMs)
  }

  /**
   * ICE restart: the host is the only side that makes a new offer (PROTOCOL.md 2.5); main numbers it
   * seq + 1. One offer at a time: an answer to an overtaken offer would be refused by main.
   */
  const restart = async (): Promise<void> => {
    const connection = pc
    if (closed || !lost || !connection) return
    if (!offerPending) {
      try {
        // Fresh TURN credentials for the new candidates.
        const begin = await bridge.invoke('rtc:begin')
        if (closed || !lost) return
        if (begin.ok) {
          try {
            connection.setConfiguration(peerConnectionConfig(begin.config))
          } catch {
            // The previous servers stay in use.
          }
        }
        await offer(connection, true)
      } catch {
        // Tried again below; main ends the session when RECONNECT_TIMEOUT_MS has passed.
      }
    }
    scheduleRestart(ICE_RESTART_RETRY_MS)
  }

  const onCommand = (command: SessionCommand): void => {
    if (!init || command.sessionId !== init.sessionId || closed) return
    switch (command.cmd) {
      case 'end':
        sendControl({ t: 'bye', reason: command.reason })
        // Give the frame a moment to leave before the transport closes.
        setTimeout(shutdown, 100)
        return
      case 'permissions': {
        const previous = permissions
        permissions = command.permissions
        if (previous.files && !permissions.files) transfers.cancelAll('not-permitted', true)
        if (previous.clipboard && !permissions.clipboard) clipboard.reset()
        if (helloSent) sendControl({ t: 'permissions', permissions })
        return
      }
      case 'displays':
        displays = command.list
        currentDisplay = command.current
        // A display that disappeared was replaced by main's fallback selection, a display whose
        // resolution changed needs a new capture: the track of the sender is replaced either way.
        enqueueCapture(false, announceDisplays)
        return
      case 'clipboard':
        clipboard.sendLocal(command.text)
        return
      case 'chat':
        if (ready()) sendControl({ t: 'chat', id: command.message.id, text: command.message.text, ts: command.message.ts })
        return
    }
  }

  const run = async (): Promise<void> => {
    init = await bridge.invoke('host:getInit')
    const sessionId = init.sessionId
    permissions = init.permissions
    displays = init.displays
    currentDisplay = init.currentDisplay

    bridge.on('session:command', onCommand)
    bridge.on('rtc:description', (description) => {
      if (description.sessionId !== sessionId || closed) return
      if (pc) void applyRemote(pc, description)
      else pendingDescriptions.push(description)
    })
    bridge.on('rtc:candidate', (event) => {
      if (event.sessionId !== sessionId || closed) return
      if (pc && remoteSet) void pc.addIceCandidate(event.candidate ?? undefined).catch(() => {})
      else pendingCandidates.push(event.candidate)
    })

    const begin = await bridge.invoke('rtc:begin')
    if (!begin.ok || closed) return shutdown()

    const connection = new RTCPeerConnection(peerConnectionConfig(begin.config))
    pc = connection
    control = connection.createDataChannel('control', { ordered: true })
    input = connection.createDataChannel('input', { ordered: true })
    control.onopen = () => {
      helloTimer = setTimeout(() => {
        if (!helloReceived) fail('protocol-error', 'no hello from the viewer')
      }, HELLO_TIMEOUT_MS)
      void sendHello()
    }
    control.onmessage = (event) => onControlMessage(event.data)
    control.onclose = () => {
      if (!closed && wasConnected) fail('connection-lost', 'the control channel closed')
    }
    input.onmessage = (event) => onInputMessage(event.data)
    input.onclose = releaseAll
    // S1: besides the two channels this side created, only file channels of accepted transfers with
    // an id the viewer may allocate; anything else is closed.
    connection.ondatachannel = (event) => {
      if (!ready() || !transfers.onChannel(event.channel)) event.channel.close()
    }

    connection.onicecandidate = (event) => {
      // Candidates travel during the first negotiation and during an ICE restart.
      if (closed || (wasConnected && !lost)) return
      bridge.send('rtc:candidate', { candidate: event.candidate ? candidateToWire(event.candidate) : null })
    }
    connection.onconnectionstatechange = () => {
      if (closed) return
      const state = connection.connectionState
      if (state === 'connected') {
        if (!wasConnected) {
          wasConnected = true
          void verify(connection)
        } else if (lost) {
          lost = false
          if (restartTimer) clearTimeout(restartTimer)
          restartTimer = null
          if (helloReceived) armHeartbeat()
          bridge.send('rtc:status', { state: 'recovered' })
        }
      } else if ((state === 'disconnected' || state === 'failed') && wasConnected && verified) {
        if (!lost) {
          lost = true
          releaseAll()
          bridge.send('rtc:status', { state: 'reconnecting' })
        }
        if (state === 'failed') {
          if (restartTimer) clearTimeout(restartTimer)
          restartTimer = null
          void restart()
        } else scheduleRestart(ICE_RESTART_AFTER_MS)
      }
    }

    let first: { stream: MediaStream; track: MediaStreamTrack }
    try {
      first = await captureTrack()
    } catch (error) {
      return fail('capture-failed', `getDisplayMedia: ${String(error)}`)
    }
    if (closed) {
      first.track.stop()
      return shutdown()
    }
    stream = first.stream
    captured = captureKey()
    const initial = senderSettings(quality.preset, quality.fps, first.track.getSettings().width ?? 0)
    first.track.contentHint = initial.contentHint
    watchTrack(first.track)
    // `maxBitrate` is always set explicitly, from the first frame.
    const transceiver = connection.addTransceiver(first.track, {
      direction: 'sendonly',
      streams: [first.stream],
      sendEncodings: [{ maxBitrate: initial.maxBitrate, maxFramerate: initial.maxFramerate, scaleResolutionDownBy: initial.scaleResolutionDownBy }]
    })
    sender = transceiver.sender
    applyCodecOrder(transceiver, 'send')

    await offer(connection, false)
    for (const description of pendingDescriptions.splice(0)) await applyRemote(connection, description)
    // A display change that arrived while the first capture was being set up.
    enqueueCapture(false)
  }

  window.addEventListener('pagehide', shutdown)
  run().catch((error: unknown) => fail('internal-error', `host engine: ${String(error)}`))
}
