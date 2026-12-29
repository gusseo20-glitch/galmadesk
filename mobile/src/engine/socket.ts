/**
 * The signaling connection's transport.
 *
 * A GalmaDesk signaling server refuses every WebSocket upgrade that carries an `Origin` header
 * (docs/PROTOCOL.md: "No browser may talk to the signaling server"), and a page's own `WebSocket`
 * always sends one. The Android app therefore opens the socket in native code (no `Origin`, like
 * the desktop app) and hands the page this small interface:
 *
 *   window.GalmaDeskNative.wsOpen(id, url) / wsSend(id, text) / wsClose(id, code)     page -> shell
 *   window.__galmadeskSocket(id, 'open' | 'message' | 'close', data)                  shell -> page
 *
 * The shell moves text frames and nothing else: it never sees a key, and everything that arrives is
 * validated by the page exactly as if it came from a WebSocket.
 *
 * Without the shell (the page opened in an ordinary browser) the browser's WebSocket is used; that
 * only works with a server that accepts browsers, which the stock server does not.
 */

export interface SocketLike {
  onopen: (() => void) | null
  onmessage: ((data: unknown) => void) | null
  /** The connection ended (after `open`) or could not be made (before it). `code` as in RFC 6455; 1006 = abnormal. */
  onclose: ((code: number) => void) | null
  send(text: string): boolean
  /** Idempotent; no event is delivered after it. */
  close(code?: number): void
}

export type SocketFactory = (url: string) => SocketLike

interface NativeShell {
  wsOpen(id: number, url: string): void
  wsSend(id: number, text: string): void
  wsClose(id: number, code: number): void
}

declare global {
  interface Window {
    GalmaDeskNative?: NativeShell
    __galmadeskSocket?: (id: number, event: string, data: unknown) => void
  }
}

let nextId = 1
const nativeSockets = new Map<number, { socket: SocketLike; open: boolean }>()

function nativeSocket(shell: NativeShell, url: string): SocketLike {
  const id = nextId++
  const entry = { open: false, socket: null as unknown as SocketLike }
  let closed = false
  entry.socket = {
    onopen: null,
    onmessage: null,
    onclose: null,
    send(text) {
      if (closed || !entry.open) return false
      shell.wsSend(id, text)
      return true
    },
    close(code = 1000) {
      if (closed) return
      closed = true
      nativeSockets.delete(id)
      shell.wsClose(id, code)
    }
  }
  nativeSockets.set(id, entry)
  window.__galmadeskSocket ??= (socketId, event, data) => {
    const target = nativeSockets.get(socketId)
    if (!target) return
    if (event === 'open') {
      target.open = true
      target.socket.onopen?.()
    } else if (event === 'message') {
      target.socket.onmessage?.(data)
    } else if (event === 'close') {
      nativeSockets.delete(socketId)
      target.open = false
      target.socket.onclose?.(typeof data === 'number' ? data : 1006)
    }
  }
  shell.wsOpen(id, url)
  return entry.socket
}

function browserSocket(url: string): SocketLike {
  const ws = new WebSocket(url)
  let closed = false
  const socket: SocketLike = {
    onopen: null,
    onmessage: null,
    onclose: null,
    send(text) {
      if (closed || ws.readyState !== WebSocket.OPEN) return false
      ws.send(text)
      return true
    },
    close(code = 1000) {
      if (closed) return
      closed = true
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null
      try {
        ws.close(code)
      } catch {
        // never opened
      }
    }
  }
  ws.onopen = () => socket.onopen?.()
  ws.onmessage = (event) => socket.onmessage?.(event.data)
  ws.onclose = (event) => {
    if (closed) return
    closed = true
    socket.onclose?.(event.code)
  }
  return socket
}

/** True inside the Android app. */
export const hasNativeShell = (): boolean => typeof window !== 'undefined' && typeof window.GalmaDeskNative?.wsOpen === 'function'

export const defaultSocketFactory: SocketFactory = (url) => {
  const shell = typeof window !== 'undefined' ? window.GalmaDeskNative : undefined
  return shell && typeof shell.wsOpen === 'function' ? nativeSocket(shell, url) : browserSocket(url)
}
