/**
 * The only place of the main process that touches `ipcMain` and `webContents.send`.
 *
 *   ipc.handle(channel, handler)   renderer -> main request (IpcInvokeMap)
 *   ipc.on(channel, listener)      renderer -> main one-way message (IpcSendMap)
 *   ipc.sendTo(target, channel, …) main -> renderer event (IpcEventMap)
 *
 * Before a handler runs, every incoming message is checked:
 *   1. it comes from the MAIN FRAME of one of our windows, loaded from app://galmadesk (or from the
 *      dev server in `electron-vite dev`);
 *   2. that window's role may use the channel (IPC_ROLES);
 *   3. the argument list parses with the channel's zod schema (ipc-schemas.ts). Handlers receive the
 *      PARSED values (normalised, without unknown keys).
 * A refused invoke rejects with a terse error; a refused one-way message is dropped and logged.
 *
 * Event queue: events for a window are held until that window's `<role>:getInit` has been answered
 * and are delivered right after the answer. Events queued BEFORE the handler ran are discarded (the
 * snapshot it returns already contains them), so `getInit` handlers must be synchronous.
 */
import { ipcMain as electronIpcMain } from 'electron'
import {
  IPC_EVENT_ROLES,
  IPC_ROLES,
  isInitChannel,
  type IpcEventChannel,
  type IpcEventMap,
  type IpcInvokeChannel,
  type IpcInvokeMap,
  type IpcSendChannel,
  type IpcSendMap,
  type WindowRole
} from '@shared/ipc'
import { IPC_INVOKE_SCHEMAS, IPC_SEND_SCHEMAS } from '@shared/ipc-schemas'
import { APP_ORIGIN } from '../app-protocol'

/** Events held for one window that never asked for its init are capped (oldest dropped first). */
export const IPC_EVENT_QUEUE_MAX = 500

// Structural views of the Electron objects involved, so that tests can pass plain fakes.
export interface IpcFrame {
  readonly origin: string
  readonly url: string
}
export interface IpcTarget {
  readonly id: number
  isDestroyed(): boolean
  send(channel: string, ...args: unknown[]): void
}
export interface IpcSender extends IpcTarget {
  readonly mainFrame: IpcFrame | null
}
export interface IpcIncomingEvent {
  readonly sender: IpcSender
  readonly senderFrame: IpcFrame | null
}
export interface IpcMainLike {
  handle(channel: string, listener: (event: IpcIncomingEvent, ...args: unknown[]) => unknown): void
  removeHandler(channel: string): void
  on(channel: string, listener: (event: IpcIncomingEvent, ...args: unknown[]) => void): unknown
  removeListener(channel: string, listener: (event: IpcIncomingEvent, ...args: unknown[]) => void): unknown
}

/** Who is calling. Handlers never get the raw Electron event. */
export interface IpcCaller {
  readonly role: WindowRole
  /** Session of the calling window (viewer, host, accept, indicator); null for the main window. */
  readonly sessionId: string | null
  readonly webContentsId: number
}

export interface TypedIpcOptions {
  /** Which of our windows a webContents is (WindowManager.infoOf); null for anything else. */
  resolveWindow(webContentsId: number): { role: WindowRole; sessionId: string | null } | null
  /** `ELECTRON_RENDERER_URL` in `electron-vite dev`; null / omitted otherwise. */
  devServerUrl?: string | null
  log?: { warn(message: string, meta?: Record<string, unknown>): void }
  /** Defaults to Electron's `ipcMain`. */
  ipcMain?: IpcMainLike
}

export type InvokeHandler<K extends IpcInvokeChannel> = (
  caller: IpcCaller,
  ...args: IpcInvokeMap[K]['args']
) => IpcInvokeMap[K]['result'] | Promise<IpcInvokeMap[K]['result']>

export type SendListener<K extends IpcSendChannel> = (caller: IpcCaller, ...args: IpcSendMap[K]) => void

export interface TypedIpc {
  /** Registers THE handler of an invoke channel. Throws when the channel already has one. */
  handle<K extends IpcInvokeChannel>(channel: K, handler: InvokeHandler<K>): void
  /** Registers THE listener of a one-way channel. Throws when the channel already has one. */
  on<K extends IpcSendChannel>(channel: K, listener: SendListener<K>): void
  /**
   * Sends (or queues, see the file comment) an event. Returns false when the target is destroyed or
   * is not one of our windows; throws when the window's role may not receive the channel (a bug).
   */
  sendTo<K extends IpcEventChannel>(target: IpcTarget, channel: K, ...args: IpcEventMap[K]): boolean
  /** True once the window's `getInit` was answered and its queue flushed. */
  isReady(target: IpcTarget): boolean
  /** Channels without a handler / listener yet (the composition root checks this is empty). */
  missing(): string[]
  /** Removes every handler and listener (tests, shutdown). */
  dispose(): void
}

interface WindowQueue {
  ready: boolean
  events: [channel: string, args: unknown[]][]
}

function sameOrigin(url: string, base: string): boolean {
  try {
    return new URL(url).origin === new URL(base).origin
  } catch {
    return false
  }
}

function isThenable(value: unknown): boolean {
  return typeof value === 'object' && value !== null && typeof (value as { then?: unknown }).then === 'function'
}

export function createTypedIpc(options: TypedIpcOptions): TypedIpc {
  const ipcMain: IpcMainLike = options.ipcMain ?? (electronIpcMain as unknown as IpcMainLike)
  const devServerUrl = options.devServerUrl ?? null
  const warn = options.log?.warn.bind(options.log) ?? ((): void => {})
  const queues = new WeakMap<IpcTarget, WindowQueue>()
  const handled = new Set<string>()
  const listeners = new Map<string, (event: IpcIncomingEvent, ...args: unknown[]) => void>()

  const queueOf = (target: IpcTarget): WindowQueue => {
    let queue = queues.get(target)
    if (!queue) {
      queue = { ready: false, events: [] }
      queues.set(target, queue)
    }
    return queue
  }

  /** Checks 1 and 2 of the file comment. Returns null when the message must be refused. */
  const authorize = (event: IpcIncomingEvent, channel: IpcInvokeChannel | IpcSendChannel): IpcCaller | null => {
    const frame = event.senderFrame
    if (!frame || frame !== event.sender.mainFrame) return null
    const trusted = frame.origin === APP_ORIGIN || (devServerUrl !== null && sameOrigin(frame.url, devServerUrl))
    if (!trusted) return null
    const window = options.resolveWindow(event.sender.id)
    if (!window || !IPC_ROLES[channel].includes(window.role)) return null
    return { role: window.role, sessionId: window.sessionId, webContentsId: event.sender.id }
  }

  const flush = (target: IpcTarget): void => {
    const queue = queueOf(target)
    queue.ready = true
    const events = queue.events.splice(0)
    if (target.isDestroyed()) return
    for (const [channel, args] of events) target.send(channel, ...args)
  }

  return {
    handle(channel, handler) {
      if (handled.has(channel)) throw new Error(`ipc: ${channel} already has a handler`)
      handled.add(channel)
      const schema = IPC_INVOKE_SCHEMAS[channel]
      const init = isInitChannel(channel)
      ipcMain.handle(channel, (event, ...raw) => {
        const caller = authorize(event, channel)
        if (!caller) {
          warn('ipc call refused', { channel, webContentsId: event.sender.id })
          throw new Error(`ipc: ${channel} not allowed`)
        }
        const parsed = schema.safeParse(raw)
        if (!parsed.success) {
          warn('ipc call with invalid arguments', { channel, role: caller.role, where: parsed.error.issues.map((issue) => issue.path.join('.')) })
          throw new Error(`ipc: ${channel} invalid arguments`)
        }
        const args = parsed.data as IpcInvokeMap[typeof channel]['args']
        if (!init) return handler(caller, ...args)

        const queue = queueOf(event.sender)
        queue.ready = false
        queue.events.length = 0
        const result = handler(caller, ...args)
        if (isThenable(result)) throw new Error(`ipc: ${channel} must answer synchronously`)
        // After Electron has posted the reply (which happens when this function returns).
        setImmediate(() => flush(event.sender))
        return result
      })
    },

    on(channel, listener) {
      if (listeners.has(channel)) throw new Error(`ipc: ${channel} already has a listener`)
      const schema = IPC_SEND_SCHEMAS[channel]
      const wrapped = (event: IpcIncomingEvent, ...raw: unknown[]): void => {
        const caller = authorize(event, channel)
        if (!caller) {
          warn('ipc message refused', { channel, webContentsId: event.sender.id })
          return
        }
        const parsed = schema.safeParse(raw)
        if (!parsed.success) {
          warn('ipc message with invalid arguments', { channel, role: caller.role, where: parsed.error.issues.map((issue) => issue.path.join('.')) })
          return
        }
        listener(caller, ...(parsed.data as IpcSendMap[typeof channel]))
      }
      listeners.set(channel, wrapped)
      ipcMain.on(channel, wrapped)
    },

    sendTo(target, channel, ...args) {
      if (target.isDestroyed()) return false
      const window = options.resolveWindow(target.id)
      if (!window) return false
      if (!IPC_EVENT_ROLES[channel].includes(window.role)) throw new Error(`ipc: ${channel} cannot be sent to a ${window.role} window`)
      const queue = queueOf(target)
      if (queue.ready) {
        target.send(channel, ...args)
        return true
      }
      queue.events.push([channel, args])
      if (queue.events.length > IPC_EVENT_QUEUE_MAX) {
        queue.events.shift()
        warn('ipc event queue overflow, oldest event dropped', { role: window.role, webContentsId: target.id })
      }
      return true
    },

    isReady(target) {
      return queues.get(target)?.ready ?? false
    },

    missing() {
      const all = [...Object.keys(IPC_INVOKE_SCHEMAS), ...Object.keys(IPC_SEND_SCHEMAS)]
      return all.filter((channel) => !handled.has(channel) && !listeners.has(channel))
    },

    dispose() {
      for (const channel of handled) ipcMain.removeHandler(channel)
      handled.clear()
      for (const [channel, wrapped] of listeners) ipcMain.removeListener(channel, wrapped)
      listeners.clear()
    }
  }
}
