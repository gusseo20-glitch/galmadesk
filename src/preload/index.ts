/**
 * The only preload: exposes `window.galma`, the typed bridge of src/shared/ipc.ts (GalmaBridge).
 *
 *   galma.invoke(channel, …)   -> ipcRenderer.invoke   (IpcInvokeMap)
 *   galma.send(channel, …)     -> ipcRenderer.send     (IpcSendMap)
 *   galma.on(channel, fn)      <- main events          (IpcEventMap), returns the unsubscribe function
 *   galma.getPathForFile(file) -> webUtils.getPathForFile (+ `files:grant` to main, changelog A5)
 *
 * Rules
 *  - Bundled to ONE CommonJS file (out/preload/index.cjs): a sandboxed preload cannot require()
 *    sibling chunks nor Node builtins and has no Buffer. Only `electron` is imported at run time;
 *    from src/shared only dependency-free modules (never zod).
 *  - `ipcRenderer` is never exposed. Channel names are checked against allow-lists built from the
 *    shared maps; main checks role and arguments again (src/main/ipc/typed.ts).
 *  - Events are dispatched from one place, so they can be HELD while a `<role>:getInit` call is
 *    pending and delivered right after its answer: a page may subscribe before or just after
 *    awaiting its init and never sees an event that is older than the snapshot it got.
 */
import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { IPC_CHANNEL_KIND, IPC_EVENT_ROLES, PRELOAD_ONLY_CHANNELS, isInitChannel } from '@shared/ipc'

type Listener = (...args: unknown[]) => void

const kinds: Readonly<Record<string, 'invoke' | 'send'>> = IPC_CHANNEL_KIND
const isChannel = (channel: unknown, kind: 'invoke' | 'send'): channel is string =>
  typeof channel === 'string' && Object.hasOwn(kinds, channel) && kinds[channel] === kind
/** Channels the page may not send: only this preload produces them (changelog A5). */
const preloadOnly: readonly string[] = PRELOAD_ONLY_CHANNELS
const isEventChannel = (channel: unknown): channel is string => typeof channel === 'string' && Object.hasOwn(IPC_EVENT_ROLES, channel)

const listeners = new Map<string, Set<Listener>>()
const held: [channel: string, args: unknown[]][] = []
let pendingInits = 0

function deliver(channel: string, args: unknown[]): void {
  const set = listeners.get(channel)
  if (!set) return
  for (const listener of [...set]) {
    if (!set.has(listener)) continue
    try {
      listener(...args)
    } catch (error) {
      console.error(`galma.on(${channel}) listener failed`, error)
    }
  }
}

for (const channel of Object.keys(IPC_EVENT_ROLES)) {
  ipcRenderer.on(channel, (_event, ...args: unknown[]) => {
    if (pendingInits > 0) held.push([channel, args])
    else deliver(channel, args)
  })
}

function initSettled(): void {
  // A macrotask: the page's own continuation of `await galma.invoke('…:getInit')` runs first.
  setTimeout(() => {
    pendingInits -= 1
    if (pendingInits > 0) return
    for (const [channel, args] of held.splice(0)) deliver(channel, args)
  }, 0)
}

contextBridge.exposeInMainWorld('galma', {
  invoke(channel: unknown, ...args: unknown[]): Promise<unknown> {
    if (!isChannel(channel, 'invoke')) return Promise.reject(new Error(`galma.invoke: channel not allowed: ${String(channel)}`))
    if (!isInitChannel(channel)) return ipcRenderer.invoke(channel, ...args)
    pendingInits += 1
    return ipcRenderer.invoke(channel, ...args).finally(initSettled)
  },

  send(channel: unknown, ...args: unknown[]): void {
    if (!isChannel(channel, 'send') || preloadOnly.includes(channel)) throw new Error(`galma.send: channel not allowed: ${String(channel)}`)
    ipcRenderer.send(channel, ...args)
  },

  on(channel: unknown, listener: unknown): () => void {
    if (!isEventChannel(channel)) throw new Error(`galma.on: channel not allowed: ${String(channel)}`)
    if (typeof listener !== 'function') throw new Error('galma.on: listener must be a function')
    const fn = listener as Listener
    let set = listeners.get(channel)
    if (!set) {
      set = new Set()
      listeners.set(channel, set)
    }
    set.add(fn)
    return () => {
      listeners.get(channel)?.delete(fn)
    }
  },

  getPathForFile(file: unknown): string {
    let path = ''
    try {
      path = webUtils.getPathForFile(file as File)
    } catch {
      return ''
    }
    if (typeof path !== 'string' || path === '') return ''
    // The path of a file the user really dropped or picked: tell main, which then lets this window's
    // session read it. Main ignores the message from any window that is not a viewer.
    try {
      ipcRenderer.send('files:grant', { path })
    } catch {
      // the bridge is going away; the transfer will be refused
    }
    return path
  }
})
