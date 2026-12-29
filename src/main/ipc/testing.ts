/**
 * In-memory stand-in for `TypedIpc`, for the unit tests of the modules that register handlers
 * (ipc/core.ts, ipc/session.ts, ipc/platform.ts) and of the services that send events.
 *
 *   const ipc = createFakeIpc()
 *   registerSessionIpc({ ...ctx, ipc })
 *   const result = await ipc.invoke({ role: 'main' }, 'connect:start', { id: '123456789', viewOnly: false })
 *   ipc.emit({ role: 'host', sessionId: 's1' }, 'host:input', [{ t: 'r' }])
 *   expect(ipc.sent).toContainEqual({ webContentsId: 7, channel: 'viewer:state', args: [state] })
 *
 * It applies the same role and schema checks as the real layer, so a test cannot call a handler
 * in a way the app never could. Not used by production code.
 */
import { IPC_ROLES, type IpcEventChannel, type IpcInvokeChannel, type IpcInvokeMap, type IpcSendChannel, type IpcSendMap, type WindowRole } from '@shared/ipc'
import { IPC_INVOKE_SCHEMAS, IPC_SEND_SCHEMAS } from '@shared/ipc-schemas'
import type { InvokeHandler, IpcCaller, SendListener, TypedIpc } from './typed'

export interface FakeCaller {
  role: WindowRole
  sessionId?: string | null
  webContentsId?: number
}

export interface FakeIpc extends TypedIpc {
  /** Calls the registered handler as a window of the given role would. Rejects like the real layer. */
  invoke<K extends IpcInvokeChannel>(caller: FakeCaller, channel: K, ...args: IpcInvokeMap[K]['args']): Promise<IpcInvokeMap[K]['result']>
  /** Delivers a one-way message. Returns false when it was refused (role or schema). */
  emit<K extends IpcSendChannel>(caller: FakeCaller, channel: K, ...args: IpcSendMap[K]): boolean
  /** Every event passed to `sendTo`, in order. */
  readonly sent: { webContentsId: number; channel: IpcEventChannel; args: unknown[] }[]
}

export function createFakeIpc(): FakeIpc {
  const handlers = new Map<string, (caller: IpcCaller, ...args: never[]) => unknown>()
  const listeners = new Map<string, (caller: IpcCaller, ...args: never[]) => void>()
  const sent: FakeIpc['sent'] = []
  const callerOf = (caller: FakeCaller): IpcCaller => ({ role: caller.role, sessionId: caller.sessionId ?? null, webContentsId: caller.webContentsId ?? 1 })

  return {
    sent,
    handle<K extends IpcInvokeChannel>(channel: K, handler: InvokeHandler<K>) {
      if (handlers.has(channel)) throw new Error(`ipc: ${channel} already has a handler`)
      handlers.set(channel, handler as unknown as (caller: IpcCaller, ...args: never[]) => unknown)
    },
    on<K extends IpcSendChannel>(channel: K, listener: SendListener<K>) {
      if (listeners.has(channel)) throw new Error(`ipc: ${channel} already has a listener`)
      listeners.set(channel, listener as unknown as (caller: IpcCaller, ...args: never[]) => void)
    },
    sendTo(target, channel, ...args) {
      if (target.isDestroyed()) return false
      sent.push({ webContentsId: target.id, channel, args })
      return true
    },
    isReady: () => true,
    missing() {
      const all = [...Object.keys(IPC_INVOKE_SCHEMAS), ...Object.keys(IPC_SEND_SCHEMAS)]
      return all.filter((channel) => !handlers.has(channel) && !listeners.has(channel))
    },
    dispose() {
      handlers.clear()
      listeners.clear()
    },
    async invoke(caller, channel, ...args) {
      const handler = handlers.get(channel)
      if (!handler) throw new Error(`ipc: ${channel} has no handler`)
      if (!IPC_ROLES[channel].includes(caller.role)) throw new Error(`ipc: ${channel} not allowed`)
      const parsed = IPC_INVOKE_SCHEMAS[channel].safeParse(args)
      if (!parsed.success) throw new Error(`ipc: ${channel} invalid arguments`)
      return (await handler(callerOf(caller), ...(parsed.data as unknown as never[]))) as IpcInvokeMap[typeof channel]['result']
    },
    emit(caller, channel, ...args) {
      const listener = listeners.get(channel)
      if (!listener) throw new Error(`ipc: ${channel} has no listener`)
      if (!IPC_ROLES[channel].includes(caller.role)) return false
      const parsed = IPC_SEND_SCHEMAS[channel].safeParse(args)
      if (!parsed.success) return false
      listener(callerOf(caller), ...(parsed.data as unknown as never[]))
      return true
    }
  }
}
