import { describe, expect, it } from 'vitest'
import { CHAT_HISTORY_MAX, CHAT_MAX_CHARS } from '@shared/constants'
import { ViewerControlMessageSchema } from '@shared/protocol'
import { createChatLog } from './chat-log'

describe('chat log', () => {
  it('composes valid wire messages with distinct ids', () => {
    const log = createChatLog('v')
    const one = log.compose('  hola  ', 1234.5)!
    const two = log.compose('¿qué tal?', 1300)!
    expect(one.wire).toEqual({ t: 'chat', id: one.message.id, text: 'hola', ts: 1234 })
    expect(ViewerControlMessageSchema.safeParse(one.wire).success).toBe(true)
    expect(two.message.id).not.toBe(one.message.id)
    expect(log.messages.map((message) => [message.from, message.text])).toEqual([
      ['local', 'hola'],
      ['local', '¿qué tal?']
    ])
  })
  it('refuses empty and too long texts', () => {
    const log = createChatLog('v')
    expect(log.compose('   ', 0)).toBeNull()
    expect(log.compose('a'.repeat(CHAT_MAX_CHARS + 1), 0)).toBeNull()
    expect(log.compose('a'.repeat(CHAT_MAX_CHARS), 0)).not.toBeNull()
  })
  it('ignores a repeated id from the peer', () => {
    const log = createChatLog('v')
    expect(log.receive({ id: 'h1', text: 'uno', ts: 5 })).toEqual({ id: 'h1', from: 'remote', text: 'uno', ts: 5 })
    expect(log.receive({ id: 'h1', text: 'otra vez', ts: 6 })).toBeNull()
    expect(log.messages).toHaveLength(1)
  })
  it('a retracted line disappears; a remote line with the same id stays', () => {
    const log = createChatLog('v')
    const mine = log.compose('no sale', 0)!
    log.receive({ id: mine.message.id, text: 'del otro', ts: 1 })
    log.retract(mine.message.id)
    expect(log.messages.map((message) => message.from)).toEqual(['remote'])
  })
  it('keeps at most CHAT_HISTORY_MAX lines', () => {
    const log = createChatLog('v')
    for (let i = 0; i < CHAT_HISTORY_MAX + 20; i++) log.receive({ id: `h${i}`, text: String(i), ts: i })
    expect(log.messages).toHaveLength(CHAT_HISTORY_MAX)
    expect(log.messages[0]!.text).toBe('20')
  })
})
