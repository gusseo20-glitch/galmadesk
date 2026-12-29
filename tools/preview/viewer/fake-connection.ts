// A ViewerConnection without WebRTC: a canvas-generated MediaStream plays the remote screen and
// everything the UI asks for is written to the preview log.
import { createEmitter } from '@shared/emitter'
import type { ChatMessage } from '@shared/ipc'
import type { EndReason, InputMessage, Permissions } from '@shared/protocol'
import type {
  ConnectionStats,
  RemoteDirResult,
  RemoteHost,
  TransferView,
  ViewerConnection,
  ViewerConnectionEvents,
  ViewerConnectionOptions,
  ViewerConnectionState
} from '../../../src/renderer/rtc/types'
import { DISPLAYS, LAYOUT_ES, LAYOUT_US, REMOTE_FS, REMOTE_HOME, STATS, chatScript, transferScript, type PreviewParams } from './scenario'

export interface LogEntry {
  /** `input` = an InputMessage that would travel; `dropped` = refused by the connection rules. */
  kind: 'input' | 'dropped' | 'call'
  name: string
  data?: unknown
}

export interface FakeConnection extends ViewerConnection {
  /** Preview-only controls. */
  readonly fake: {
    open(withVideo: boolean): void
    setStatus(status: ViewerConnectionState['status']): void
    setPermissions(permissions: Permissions): void
    receiveChat(text: string): void
    setTransfers(transfers: TransferView[]): void
    close(reason: EndReason, by: 'local' | 'remote'): void
  }
}

interface Scene {
  pointer: { x: number; y: number } | null
  buttons: Set<number>
  keys: Set<string>
  lines: string[]
  display: number
}

function drawDesktop(ctx: CanvasRenderingContext2D, width: number, height: number, scene: Scene, frame: number): void {
  const s = width / 1280
  ctx.save()
  ctx.scale(s, s)
  const h = height / s
  const gradient = ctx.createLinearGradient(0, 0, 150, h)
  const palettes = [
    ['#f9d7a8', '#f2a488', '#c8708f', '#5d4a8c'],
    ['#a8d7f9', '#88b4f2', '#7088c8', '#3a4a8c'],
    ['#c9f0c0', '#8fd6a0', '#4fa58a', '#2c5d5a']
  ]
  const palette = palettes[scene.display % palettes.length] ?? palettes[0]!
  palette.forEach((colour, index) => gradient.addColorStop([0, 0.34, 0.62, 1][index] ?? 1, colour))
  ctx.fillStyle = gradient
  ctx.fillRect(0, 0, 1280, h)
  ctx.fillStyle = 'rgba(255,241,208,0.85)'
  ctx.beginPath()
  ctx.arc(920, 210, 60, 0, Math.PI * 2)
  ctx.fill()
  ctx.fillStyle = 'rgba(74,59,120,0.55)'
  ctx.beginPath()
  ctx.ellipse(370, h + 50, 490, 280, 0, 0, Math.PI * 2)
  ctx.fill()
  ctx.fillStyle = 'rgba(56,44,97,0.7)'
  ctx.beginPath()
  ctx.ellipse(930, h + 80, 550, 300, 0, 0, Math.PI * 2)
  ctx.fill()

  const windowAt = (x: number, y: number, w: number, hh: number, title: string): void => {
    ctx.shadowColor = 'rgba(30,20,60,0.35)'
    ctx.shadowBlur = 40
    ctx.shadowOffsetY = 18
    ctx.fillStyle = '#fff'
    ctx.beginPath()
    ctx.roundRect(x, y, w, hh, 9)
    ctx.fill()
    ctx.shadowColor = 'transparent'
    ctx.fillStyle = '#ece9f1'
    ctx.beginPath()
    ctx.roundRect(x, y, w, 30, [9, 9, 0, 0])
    ctx.fill()
    ctx.fillStyle = '#4b4658'
    ctx.font = '600 11px system-ui, sans-serif'
    ctx.fillText(title, x + 10, y + 19)
  }
  windowAt(96, 84, 640, 400, 'Gastos de casa 2026 — Hoja de cálculo')
  const rows = [
    ['Concepto', 'Enero', 'Febrero', 'Marzo', 'Abril'],
    ['Alquiler', '650,00', '650,00', '650,00', '650,00'],
    ['Luz', '71,30', '64,12', '58,90', '49,75'],
    ['Agua', '22,40', '22,40', '24,10', '24,10'],
    ['Internet y móvil', '39,90', '39,90', '39,90', '39,90'],
    ['Compra', '312,55', '298,04', '334,81', '301,20'],
    ['Farmacia', '18,20', '9,95', '31,60', '12,35'],
    ['Transporte', '40,00', '40,00', '40,00', '40,00'],
    ['Total', '1154,35', '1124,41', '1179,31', '1117,30']
  ]
  ctx.strokeStyle = '#e4e1ea'
  ctx.lineWidth = 1
  rows.forEach((row, r) => {
    const y = 114 + r * 26
    if (r === 0 || r === rows.length - 1) {
      ctx.fillStyle = r === 0 ? '#f5f3f8' : '#fbf4e6'
      ctx.fillRect(96, y, 640, 26)
    }
    ctx.beginPath()
    ctx.moveTo(96, y + 26)
    ctx.lineTo(736, y + 26)
    ctx.stroke()
    row.forEach((cell, c) => {
      ctx.fillStyle = '#26222e'
      ctx.font = `${r === 0 || r === rows.length - 1 ? '600' : '400'} 11px system-ui, sans-serif`
      if (c === 0) ctx.fillText(cell, 106, y + 17)
      else {
        const right = 96 + 180 + c * 115 - 10
        ctx.fillText(cell, right - ctx.measureText(cell).width, y + 17)
      }
    })
  })

  windowAt(800, 300, 330, 250, 'Lo que llega del visor')
  ctx.fillStyle = '#26222e'
  ctx.font = '11px ui-monospace, monospace'
  scene.lines.slice(-12).forEach((line, index) => ctx.fillText(line.slice(0, 48), 812, 350 + index * 16))
  ctx.font = '600 11px system-ui, sans-serif'
  ctx.fillStyle = '#6a6478'
  ctx.fillText(`teclas: ${[...scene.keys].join(' ') || '—'}`.slice(0, 50), 812, 544)

  ctx.fillStyle = 'rgba(255,255,255,0.3)'
  ctx.beginPath()
  ctx.roundRect(640 - 150, h - 64, 300, 50, 16)
  ctx.fill()
  ;['#f6b352', '#5aa9e6', '#7bc47f', '#e8707e', '#9b8fd9', '#f2f0f5'].forEach((colour, index) => {
    ctx.fillStyle = colour
    ctx.beginPath()
    ctx.roundRect(640 - 138 + index * 46, h - 56, 34, 34, 9)
    ctx.fill()
  })
  ctx.fillStyle = '#fff'
  ctx.font = '600 12px system-ui, sans-serif'
  const clock = `10:${String(54 + (Math.floor(frame / 600) % 5)).padStart(2, '0')}`
  ctx.fillText(clock, 1280 - 54, h - 26)
  ctx.restore()

  // the "remote cursor": where the last pointer message landed (in frame pixels)
  const p = scene.pointer ?? { x: 598 / 1280, y: 262 / 720 }
  const cx = Math.min(width - 1, Math.floor(p.x * width))
  const cy = Math.min(height - 1, Math.floor(p.y * height))
  ctx.save()
  ctx.translate(cx, cy)
  ctx.scale(s * 1.1, s * 1.1)
  ctx.beginPath()
  ctx.moveTo(0, 0)
  ctx.lineTo(0, 16)
  ctx.lineTo(4.5, 12)
  ctx.lineTo(8, 19)
  ctx.lineTo(10.5, 18)
  ctx.lineTo(7, 11)
  ctx.lineTo(12.5, 11)
  ctx.closePath()
  ctx.fillStyle = scene.buttons.size > 0 ? '#ffb224' : '#fff'
  ctx.strokeStyle = '#16131c'
  ctx.lineWidth = 1.4
  ctx.fill()
  ctx.stroke()
  ctx.restore()
}

export function createFakeConnection(options: ViewerConnectionOptions, params: PreviewParams, log: (entry: LogEntry) => void): FakeConnection {
  const emitter = createEmitter<ViewerConnectionEvents>()
  let state: ViewerConnectionState = { status: 'idle', hasVideo: false, closed: null }
  let stream: MediaStream | null = null
  let remote: RemoteHost | null = null
  let permissions: Permissions = { control: false, clipboard: false, files: false }
  let chat: ChatMessage[] = []
  let transfers: TransferView[] = []
  let stats: ConnectionStats | null = null
  let timers: ReturnType<typeof setInterval>[] = []
  let chatSeq = 100
  let transferSeq = 100
  const scene: Scene = { pointer: null, buttons: new Set(), keys: new Set(), lines: [], display: 0 }
  const displays = DISPLAYS.slice(0, Math.max(1, params.displays))
  const canvas = document.createElement('canvas')
  let frame = 0

  const setState = (patch: Partial<ViewerConnectionState>): void => {
    state = { ...state, ...patch }
    emitter.emit('state', state)
  }
  const resizeCanvas = (): void => {
    const display = displays[scene.display] ?? displays[0]!
    canvas.width = display.width
    canvas.height = display.height
  }
  const paint = (): void => {
    const ctx = canvas.getContext('2d')
    if (ctx) drawDesktop(ctx, canvas.width, canvas.height, scene, frame++)
  }
  const applyInput = (message: InputMessage): void => {
    if (message.t === 'm' || message.t === 'b' || message.t === 'w') scene.pointer = { x: message.x, y: message.y }
    if (message.t === 'b') {
      if (message.down) scene.buttons.add(message.b)
      else scene.buttons.delete(message.b)
      scene.lines.push(`botón ${message.b} ${message.down ? 'abajo' : 'arriba'} (${message.x.toFixed(3)}, ${message.y.toFixed(3)})`)
    } else if (message.t === 'w') scene.lines.push(`rueda dx=${Math.round(message.dx)} dy=${Math.round(message.dy)}`)
    else if (message.t === 'k') {
      if (message.down) scene.keys.add(message.code)
      else scene.keys.delete(message.code)
      if (message.down) scene.lines.push(`tecla ${message.code}${message.repeat ? ' (rep)' : ''} mods=${message.mods}`)
    } else if (message.t === 'x') scene.lines.push(`texto «${message.s}»`)
    else if (message.t === 'r') {
      scene.keys.clear()
      scene.buttons.clear()
      scene.lines.push('soltar todo')
    }
  }
  const canSend = (): boolean => state.status === 'open' && permissions.control && !options.viewOnly && (remote?.capabilities.includes('input') ?? false)

  const open = (withVideo: boolean): void => {
    resizeCanvas()
    paint()
    stream = canvas.captureStream(15)
    remote = {
      platform: 'win32',
      displays,
      currentDisplay: displays[0]!.id,
      keyboardLayout: params.layout === 'unknown' ? null : params.layout === 'same' ? LAYOUT_ES : LAYOUT_US,
      capabilities: params.hostInput ? ['input', 'action:ctrl-alt-del', 'action:lock'] : []
    }
    const previous = permissions
    permissions = params.permissions
    emitter.emit('remote', remote)
    emitter.emit('permissions', permissions, previous)
    emitter.emit('stream', stream)
    setState({ status: 'open', hasVideo: withVideo })
    stats = STATS
    emitter.emit('stats', stats)
    timers.push(setInterval(paint, 66))
    timers.push(
      setInterval(() => {
        if (state.status !== 'open') return
        stats = { ...STATS, rttMs: 34 + Math.round(Math.random() * 8), bitrateKbps: 2200 + Math.round(Math.random() * 400) }
        emitter.emit('stats', stats)
      }, 1000)
    )
  }
  const closeAll = (reason: EndReason, by: 'local' | 'remote'): void => {
    if (state.status === 'closed') return
    for (const timer of timers) clearInterval(timer)
    timers = []
    for (const track of stream?.getTracks() ?? []) track.stop()
    setState({ status: 'closed', closed: { reason, by } })
  }

  const connection: FakeConnection = {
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
      return params.layout === 'unknown' ? null : LAYOUT_ES
    },
    get chat() {
      return chat
    },
    get transfers() {
      return transfers
    },
    get stats() {
      return stats
    },
    start() {
      log({ kind: 'call', name: 'start', data: { sessionId: options.sessionId, prefs: options.prefs, viewOnly: options.viewOnly } })
      setState({ status: 'negotiating' })
    },
    sendInput(message) {
      if (!canSend()) {
        log({ kind: 'dropped', name: message.t, data: message })
        return
      }
      applyInput(message)
      log({ kind: 'input', name: message.t, data: message })
    },
    releaseAll() {
      if (!canSend()) {
        log({ kind: 'dropped', name: 'r', data: { t: 'r' } })
        return
      }
      applyInput({ t: 'r' })
      log({ kind: 'input', name: 'r', data: { t: 'r' } })
    },
    selectDisplay(id) {
      log({ kind: 'call', name: 'selectDisplay', data: id })
      const index = displays.findIndex((display) => display.id === id)
      if (index < 0 || !remote) return
      scene.display = index
      resizeCanvas()
      paint()
      remote = { ...remote, currentDisplay: id }
      emitter.emit('remote', remote)
    },
    setQuality(preset, fps) {
      log({ kind: 'call', name: 'setQuality', data: { preset, fps } })
    },
    setKeyboardMode(mode) {
      log({ kind: 'call', name: 'setKeyboardMode', data: mode })
    },
    sendAction(name) {
      log({ kind: 'call', name: 'sendAction', data: name })
      scene.lines.push(`acción ${name}`)
    },
    setClipboardSync(enabled) {
      log({ kind: 'call', name: 'setClipboardSync', data: enabled })
    },
    sendChat(text) {
      if (state.status !== 'open' || text.trim().length === 0) return null
      const message: ChatMessage = { id: `l${chatSeq++}`, from: 'local', text, ts: Date.now() }
      chat = [...chat, message]
      log({ kind: 'call', name: 'sendChat', data: text })
      emitter.emit('chat', message)
      return message
    },
    sendFiles(files) {
      log({ kind: 'call', name: 'sendFiles', data: files })
      for (const file of files) {
        const key = `u${transferSeq++}`
        const allowed = permissions.files
        transfers = [...transfers, { key, direction: 'upload', name: file.name, size: file.size, transferred: 0, status: allowed ? 'active' : 'failed', error: allowed ? null : 'not-permitted', savedName: null, showInFolderId: null }]
        if (allowed) {
          const timer = setInterval(() => {
            transfers = transfers.map((transfer) => {
              if (transfer.key !== key || transfer.status !== 'active') return transfer
              const transferred = Math.min(transfer.size, transfer.transferred + Math.ceil(transfer.size / 12))
              return transferred >= transfer.size ? { ...transfer, transferred, status: 'done' as const } : { ...transfer, transferred }
            })
            emitter.emit('transfers', transfers)
            if (transfers.find((transfer) => transfer.key === key)?.status !== 'active') clearInterval(timer)
          }, 400)
          timers.push(timer)
        }
      }
      emitter.emit('transfers', transfers)
    },
    listRemoteDir(path): Promise<RemoteDirResult> {
      log({ kind: 'call', name: 'listRemoteDir', data: path })
      const resolved = path ?? REMOTE_HOME
      // `window.__previewBigDir = n` makes every listing n entries long (to exercise the S4 cap)
      const big = (globalThis as { __previewBigDir?: number }).__previewBigDir
      const entries = typeof big === 'number' ? Array.from({ length: big }, (_, index) => ({ name: `archivo-${String(index).padStart(5, '0')}.txt`, kind: 'file' as const, size: 1000 + index, mtime: 0 })) : REMOTE_FS[resolved]
      const cut = resolved.lastIndexOf('\\')
      const parent = resolved === REMOTE_HOME || cut <= 2 ? null : resolved.slice(0, cut)
      return new Promise((resolve) => {
        setTimeout(() => resolve(entries ? { ok: true, path: resolved, parent, entries, truncated: false } : { ok: false, error: 'access-denied' }), 60)
      })
    },
    downloadRemoteFile(path, name) {
      log({ kind: 'call', name: 'downloadRemoteFile', data: { path, name } })
      const key = `d${transferSeq++}`
      transfers = [...transfers, { key, direction: 'download', name, size: 0, transferred: 0, status: 'queued', error: null, savedName: null, showInFolderId: null }]
      emitter.emit('transfers', transfers)
      setTimeout(() => {
        transfers = transfers.map((transfer) => (transfer.key === key && transfer.status === 'queued' ? { ...transfer, size: 3_100_000, transferred: 3_100_000, status: 'done' as const, savedName: name, showInFolderId: 4 } : transfer))
        emitter.emit('transfers', transfers)
      }, 900)
    },
    cancelTransfer(key) {
      log({ kind: 'call', name: 'cancelTransfer', data: key })
      transfers = transfers.map((transfer) => (transfer.key === key ? { ...transfer, status: 'cancelled' as const } : transfer))
      emitter.emit('transfers', transfers)
    },
    retryTransfer(key) {
      log({ kind: 'call', name: 'retryTransfer', data: key })
      transfers = transfers.map((transfer) => (transfer.key === key ? { ...transfer, status: 'queued' as const, error: null, transferred: 0 } : transfer))
      emitter.emit('transfers', transfers)
    },
    close(reason = 'hangup') {
      log({ kind: 'call', name: 'close', data: reason })
      closeAll(reason, 'local')
    },
    fake: {
      open,
      setStatus: (status) => setState({ status }),
      setPermissions(next) {
        const previous = permissions
        permissions = next
        emitter.emit('permissions', permissions, previous)
      },
      receiveChat(text) {
        const message: ChatMessage = { id: `r${chatSeq++}`, from: 'remote', text, ts: Date.now() }
        chat = [...chat, message]
        emitter.emit('chat', message)
      },
      setTransfers(next) {
        transfers = next
        emitter.emit('transfers', transfers)
      },
      close: closeAll
    }
  }

  // scripted content for the panels
  chat = chatScript()
  transfers = transferScript()
  return connection
}
