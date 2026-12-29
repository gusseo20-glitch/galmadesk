/**
 * A scripted stand-in for `window.galma`, used by unit tests and by the preview harness
 * (tools/preview/shell). Nothing in the production windows imports this file.
 */
import type { GalmaBridge, IpcEventChannel, IpcEventMap, IpcInvokeChannel, IpcInvokeMap, IpcSendChannel, IpcSendMap } from '@shared/ipc'

export type FakeInvokeHandlers = {
  [K in IpcInvokeChannel]?: (...args: IpcInvokeMap[K]['args']) => IpcInvokeMap[K]['result'] | Promise<IpcInvokeMap[K]['result']>
}

export interface FakeCall {
  kind: 'invoke' | 'send'
  channel: string
  args: unknown[]
}

export interface FakeBridge extends GalmaBridge {
  /** Every invoke / send made so far, oldest first. */
  readonly calls: FakeCall[]
  /** Arguments of the calls made on one channel. */
  callsTo(channel: IpcInvokeChannel | IpcSendChannel): unknown[][]
  /** Delivers a main -> renderer event to the current listeners. */
  emit<K extends IpcEventChannel>(channel: K, ...args: IpcEventMap[K]): void
  /** Replaces or adds invoke handlers. */
  handle(handlers: FakeInvokeHandlers): void
  listenerCount(channel: IpcEventChannel): number
}

export function createFakeBridge(handlers: FakeInvokeHandlers = {}): FakeBridge {
  const table: Record<string, ((...args: never[]) => unknown) | undefined> = { ...handlers }
  const listeners = new Map<string, Set<(...args: never[]) => void>>()
  const calls: FakeCall[] = []

  const bridge: FakeBridge = {
    calls,
    callsTo: (channel) => calls.filter((call) => call.channel === channel).map((call) => call.args),
    invoke<K extends IpcInvokeChannel>(channel: K, ...args: IpcInvokeMap[K]['args']): Promise<IpcInvokeMap[K]['result']> {
      calls.push({ kind: 'invoke', channel, args })
      const handler = table[channel] as ((...a: IpcInvokeMap[K]['args']) => IpcInvokeMap[K]['result'] | Promise<IpcInvokeMap[K]['result']>) | undefined
      if (!handler) return Promise.reject(new Error(`fake bridge: no handler for ${channel}`))
      try {
        return Promise.resolve(handler(...args))
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)))
      }
    },
    send<K extends IpcSendChannel>(channel: K, ...args: IpcSendMap[K]): void {
      calls.push({ kind: 'send', channel, args })
    },
    on<K extends IpcEventChannel>(channel: K, listener: (...args: IpcEventMap[K]) => void): () => void {
      let set = listeners.get(channel)
      if (!set) {
        set = new Set()
        listeners.set(channel, set)
      }
      const entry = listener as unknown as (...args: never[]) => void
      set.add(entry)
      return () => {
        set.delete(entry)
      }
    },
    getPathForFile: () => '',
    emit(channel, ...args) {
      for (const listener of [...(listeners.get(channel) ?? [])]) (listener as (...a: unknown[]) => void)(...args)
    },
    handle(more) {
      Object.assign(table, more)
    },
    listenerCount: (channel) => listeners.get(channel)?.size ?? 0
  }
  return bridge
}
