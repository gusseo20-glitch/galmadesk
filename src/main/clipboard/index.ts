/**
 * Clipboard synchronisation core (plain text only), independent of Electron.
 *
 *  - The clipboard is polled every CLIPBOARD_POLL_MS ONLY while at least one session may share it
 *    (the service adds a session when it is connected and has the `clipboard` permission and removes
 *    it otherwise). With no session there is no timer and the clipboard is never read.
 *  - The content present when polling starts is the baseline: it is not sent. The same holds for a
 *    session added later: it starts in sync with the current content.
 *  - Echo suppression by SHA-256 digest: every session remembers the digest of the content it last
 *    sent or received; a content is sent to a session only when its digest differs.
 *  - Host sessions send on every change. Viewer sessions send only while their window is focused,
 *    and once when it gains focus if the content changed meanwhile.
 *  - Contents larger than CLIPBOARD_MAX_BYTES (UTF-8) and empty contents are never sent; a remote
 *    content larger than the limit is never written.
 *  - Reads, writes and polls run strictly one after another, so a poll can never observe a remote
 *    content half-applied and send it back.
 *
 * Splitting a content into `clipboard{id,index,count,text}` messages (PROTOCOL.md 3.4) is done by the
 * window that owns the control channel (`splitClipboardText` in src/shared/protocol.ts).
 * Clipboard text is never logged.
 */
import { createHash } from 'node:crypto'
import { CLIPBOARD_MAX_BYTES, CLIPBOARD_POLL_MS } from '@shared/constants'

export type ClipboardRole = 'host' | 'viewer'

export interface ClipboardSyncDeps {
  read(): Promise<string>
  write(text: string): Promise<void>
  /** Deliver `text` to the window that owns the connection of `sessionId`. */
  send(sessionId: string, role: ClipboardRole, text: string): void
  onError?(error: unknown, where: 'read' | 'write' | 'send'): void
  setInterval?(fn: () => void, ms: number): unknown
  clearInterval?(handle: unknown): void
  pollMs?: number
}

interface Peer {
  role: ClipboardRole
  focused: boolean
  /** Digest of the content this session is in sync with; null until the baseline was read. */
  synced: string | null
}

export const clipboardDigest = (text: string): string => createHash('sha256').update(text, 'utf8').digest('base64url')
export const clipboardBytes = (text: string): number => Buffer.byteLength(text, 'utf8')

export class ClipboardSync {
  private readonly deps: ClipboardSyncDeps
  private readonly peers = new Map<string, Peer>()
  private timer: unknown = null
  private queue: Promise<void> = Promise.resolve()
  /** Digest of the last content read or written; null when unknown. */
  private current: string | null = null
  private disposed = false

  constructor(deps: ClipboardSyncDeps) {
    this.deps = deps
  }

  /** True while the clipboard is being polled. */
  get active(): boolean {
    return this.timer !== null
  }

  has(sessionId: string): boolean {
    return this.peers.has(sessionId)
  }

  /** Resolves when every queued clipboard operation has finished (tests). */
  idle(): Promise<void> {
    return this.queue
  }

  private enqueue(task: () => Promise<void>): void {
    this.queue = this.queue.then(task, task).catch(() => undefined)
  }

  /** The session may share the clipboard from now on. Idempotent (updates the focus state). */
  add(sessionId: string, role: ClipboardRole, focused: boolean): void {
    if (this.disposed) return
    const existing = this.peers.get(sessionId)
    if (existing) {
      existing.role = role
      if (role === 'viewer') this.setFocused(sessionId, focused)
      return
    }
    const peer: Peer = { role, focused: role === 'host' ? true : focused, synced: null }
    this.peers.set(sessionId, peer)
    // Baseline: whatever is in the clipboard now is not sent to this session.
    this.enqueue(async () => {
      if (this.peers.get(sessionId) !== peer) return
      const text = await this.readSafe()
      if (text !== null) this.current = clipboardDigest(text)
      peer.synced = this.current
    })
    this.startTimer()
  }

  /** The session may no longer share the clipboard (ended, permission revoked, not connected). */
  remove(sessionId: string): void {
    if (!this.peers.delete(sessionId)) return
    if (this.peers.size === 0) this.stopTimer()
  }

  /** Viewer sessions: the session window gained or lost the keyboard focus. */
  setFocused(sessionId: string, focused: boolean): void {
    const peer = this.peers.get(sessionId)
    if (!peer || peer.role !== 'viewer' || peer.focused === focused) return
    peer.focused = focused
    if (focused) this.poll() // "once when it gains focus if the content changed meanwhile"
  }

  /** Text received from the peer of `sessionId`. Ignored for sessions that may not share. */
  applyRemote(sessionId: string, text: string): void {
    if (this.disposed || typeof text !== 'string' || !this.peers.has(sessionId)) return
    if (clipboardBytes(text) > CLIPBOARD_MAX_BYTES) return
    this.enqueue(async () => {
      const peer = this.peers.get(sessionId)
      if (!peer) return
      const digest = clipboardDigest(text)
      const previous = peer.synced
      peer.synced = digest // before the write: the next poll must not send it back
      if (digest === this.current) return
      try {
        await this.deps.write(text)
        this.current = digest
      } catch (error) {
        peer.synced = previous
        this.deps.onError?.(error, 'write')
      }
    })
  }

  /** Reads the clipboard now and sends a changed content to the sessions that may get it. */
  poll(): void {
    if (this.disposed || this.peers.size === 0) return
    this.enqueue(async () => {
      if (this.peers.size === 0) return
      const text = await this.readSafe()
      if (text === null) return
      const digest = clipboardDigest(text)
      this.current = digest
      const sendable = text.length > 0 && clipboardBytes(text) <= CLIPBOARD_MAX_BYTES
      for (const [sessionId, peer] of this.peers) {
        if (peer.synced === null || peer.synced === digest) {
          peer.synced = digest
          continue
        }
        if (!peer.focused) continue // viewer: decided when its window gains focus
        peer.synced = digest
        if (!sendable) continue
        try {
          this.deps.send(sessionId, peer.role, text)
        } catch (error) {
          this.deps.onError?.(error, 'send')
        }
      }
    })
  }

  private async readSafe(): Promise<string | null> {
    try {
      const text = await this.deps.read()
      return typeof text === 'string' ? text : ''
    } catch (error) {
      this.deps.onError?.(error, 'read')
      return null
    }
  }

  private startTimer(): void {
    if (this.timer !== null) return
    const set = this.deps.setInterval ?? ((fn: () => void, ms: number): unknown => {
      const handle = setInterval(fn, ms)
      handle.unref?.()
      return handle
    })
    this.timer = set(() => this.poll(), this.deps.pollMs ?? CLIPBOARD_POLL_MS)
  }

  private stopTimer(): void {
    if (this.timer === null) return
    const clear = this.deps.clearInterval ?? ((handle: unknown): void => clearInterval(handle as NodeJS.Timeout))
    clear(this.timer)
    this.timer = null
    this.current = null
  }

  dispose(): void {
    this.disposed = true
    this.peers.clear()
    this.stopTimer()
  }
}
