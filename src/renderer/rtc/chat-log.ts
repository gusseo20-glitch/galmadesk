/**
 * Chat lines of one session (PROTOCOL.md 3.5): ids unique per sender, repeated ids ignored, at most
 * CHAT_HISTORY_MAX lines kept. In memory only.
 */
import { CHAT_HISTORY_MAX, CHAT_MAX_CHARS } from '@shared/constants'
import type { ChatMessage } from '@shared/ipc'
import type { ChatWireMessage } from '@shared/protocol'

export interface ChatLog {
  readonly messages: readonly ChatMessage[]
  /** A local line to send, or null when the text is empty or too long. */
  compose(text: string, now: number): { message: ChatMessage; wire: ChatWireMessage } | null
  /** Takes back a composed line that could not be sent. */
  retract(id: string): void
  /** A line from the peer; null when its id was seen before. */
  receive(wire: Pick<ChatWireMessage, 'id' | 'text' | 'ts'>): ChatMessage | null
}

export function createChatLog(prefix: string): ChatLog {
  let messages: ChatMessage[] = []
  let counter = 0
  const seen = new Set<string>()
  const seenOrder: string[] = []
  const push = (message: ChatMessage): void => {
    messages = [...messages, message].slice(-CHAT_HISTORY_MAX)
  }
  return {
    get messages() {
      return messages
    },
    compose(text, now) {
      const trimmed = text.trim()
      if (trimmed.length === 0 || trimmed.length > CHAT_MAX_CHARS) return null
      const id = `${prefix}${(++counter).toString(36)}`
      const message: ChatMessage = { id, from: 'local', text: trimmed, ts: Math.max(0, Math.floor(now)) }
      push(message)
      return { message, wire: { t: 'chat', id, text: trimmed, ts: message.ts } }
    },
    retract(id) {
      messages = messages.filter((message) => !(message.from === 'local' && message.id === id))
    },
    receive(wire) {
      if (seen.has(wire.id)) return null
      seen.add(wire.id)
      seenOrder.push(wire.id)
      // Bounded: ids older than twice the history can repeat without harm.
      if (seenOrder.length > CHAT_HISTORY_MAX * 2) seen.delete(seenOrder.shift()!)
      const message: ChatMessage = { id: wire.id, from: 'remote', text: wire.text, ts: wire.ts }
      push(message)
      return message
    }
  }
}
