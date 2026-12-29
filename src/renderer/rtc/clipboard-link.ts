/**
 * Clipboard over the control channel (PROTOCOL.md 3.4): outgoing contents are split into chunks,
 * incoming chunks are reassembled. Whether a content may be sent or applied is decided by the gate
 * (the `clipboard` permission, and on the viewer the toolbar toggle); main checks again on its side.
 */
import { createClipboardAssembler, splitClipboardText, type ClipboardChunk } from '@shared/protocol'

export interface ClipboardLinkOptions {
  /** True while clipboard contents may travel in either direction. */
  allowed(): boolean
  /** Sends one chunk on the control channel; false when it could not be sent. */
  send(chunk: ClipboardChunk): boolean
  /** A complete content from the peer. */
  deliver(text: string): void
}

export interface ClipboardLink {
  /** The local clipboard changed: sends it. False when nothing (or not everything) was sent. */
  sendLocal(text: string): boolean
  /** A `clipboard` control message arrived. */
  receive(chunk: ClipboardChunk): void
  /** Drops a content in progress (permission revoked, sync paused, connection lost). */
  reset(): void
}

export function createClipboardLink(options: ClipboardLinkOptions): ClipboardLink {
  const assembler = createClipboardAssembler()
  let nextId = 0
  return {
    sendLocal(text) {
      if (text.length === 0 || !options.allowed()) return false
      nextId = (nextId + 1) >>> 0
      const chunks = splitClipboardText(nextId, text)
      if (chunks === null) return false // larger than CLIPBOARD_MAX_BYTES: never sent
      for (const chunk of chunks) if (!options.send(chunk)) return false
      return true
    },
    receive(chunk) {
      if (!options.allowed()) {
        assembler.reset()
        return
      }
      const text = assembler.push(chunk)
      if (text !== null && text.length > 0) options.deliver(text)
    },
    reset: () => assembler.reset()
  }
}
