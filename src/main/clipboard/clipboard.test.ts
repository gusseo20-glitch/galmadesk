import { describe, expect, it } from 'vitest'
import { CLIPBOARD_MAX_BYTES, CLIPBOARD_POLL_MS } from '@shared/constants'
import { ClipboardSync, clipboardBytes, clipboardDigest } from './index'

function setup(initial = 'start') {
  const os = { text: initial, reads: 0, writes: [] as string[], failRead: false, failWrite: false }
  const sent: [string, string, string][] = []
  const timers = new Map<number, { fn: () => void; ms: number }>()
  let next = 1
  const errors: string[] = []
  const sync = new ClipboardSync({
    read: async () => { os.reads++; if (os.failRead) throw new Error('read'); return os.text },
    write: async (text) => { if (os.failWrite) throw new Error('write'); os.writes.push(text); os.text = text },
    send: (sessionId, role, text) => { sent.push([sessionId, role, text]) },
    onError: (_error, where) => { errors.push(where) },
    setInterval: (fn, ms) => { const id = next++; timers.set(id, { fn, ms }); return id },
    clearInterval: (handle) => { timers.delete(handle as number) }
  })
  const tick = async (): Promise<void> => { for (const t of [...timers.values()]) t.fn(); await sync.idle() }
  return { os, sent, timers, sync, errors, tick }
}

describe('ClipboardSync', () => {
  it('never reads the clipboard and has no timer without a session', async () => {
    const t = setup()
    t.sync.poll()
    t.sync.applyRemote('s', 'x')
    await t.sync.idle()
    expect(t.os.reads).toBe(0)
    expect(t.os.writes).toEqual([])
    expect(t.timers.size).toBe(0)
    expect(t.sync.active).toBe(false)
  })

  it('polls every 700 ms only while a session is added', async () => {
    const t = setup()
    t.sync.add('h', 'host', true)
    expect(t.sync.active).toBe(true)
    expect([...t.timers.values()].map((x) => x.ms)).toEqual([CLIPBOARD_POLL_MS])
    expect(CLIPBOARD_POLL_MS).toBe(700)
    t.sync.add('h', 'host', true)
    t.sync.add('v', 'viewer', false)
    expect(t.timers.size).toBe(1)
    t.sync.remove('h')
    expect(t.sync.active).toBe(true)
    t.sync.remove('v')
    t.sync.remove('v')
    expect(t.timers.size).toBe(0)
    const reads = (await t.sync.idle(), t.os.reads)
    t.sync.poll()
    await t.sync.idle()
    expect(t.os.reads).toBe(reads)
  })

  it('the content present at the start is the baseline and is not sent', async () => {
    const t = setup('secret from before the session')
    t.sync.add('h', 'host', true)
    await t.tick()
    await t.tick()
    expect(t.sent).toEqual([])
  })

  it('host: sends each change once', async () => {
    const t = setup()
    t.sync.add('h', 'host', true)
    await t.tick()
    t.os.text = 'one'
    await t.tick()
    await t.tick()
    t.os.text = 'two'
    await t.tick()
    expect(t.sent).toEqual([['h', 'host', 'one'], ['h', 'host', 'two']])
  })

  it('echo suppression: a content received from the peer is written and not sent back', async () => {
    const t = setup()
    t.sync.add('h', 'host', true)
    await t.sync.idle()
    t.sync.applyRemote('h', 'from peer')
    await t.tick()
    await t.tick()
    expect(t.os.writes).toEqual(['from peer'])
    expect(t.sent).toEqual([])
    // the user copies the same text again locally: still nothing; a new text is sent
    t.os.text = 'from peer'
    await t.tick()
    t.os.text = 'local'
    await t.tick()
    expect(t.sent).toEqual([['h', 'host', 'local']])
  })

  it('echo suppression holds when the poll races with the write', async () => {
    const t = setup()
    t.sync.add('h', 'host', true)
    t.sync.poll()
    t.sync.applyRemote('h', 'remote')
    t.sync.poll()
    await t.sync.idle()
    expect(t.sent).toEqual([])
    expect(t.os.text).toBe('remote')
  })

  it('a content received from one session is forwarded to another session, not to its origin', async () => {
    const t = setup()
    t.sync.add('a', 'host', true)
    t.sync.add('b', 'viewer', true)
    await t.sync.idle()
    t.sync.applyRemote('a', 'from a')
    await t.tick()
    expect(t.sent).toEqual([['b', 'viewer', 'from a']])
  })

  it('does not rewrite the clipboard when the remote content is already there', async () => {
    const t = setup('same')
    t.sync.add('h', 'host', true)
    await t.sync.idle()
    t.sync.applyRemote('h', 'same')
    await t.sync.idle()
    expect(t.os.writes).toEqual([])
  })

  it('viewer: nothing while unfocused, once on focus gain if the content changed meanwhile', async () => {
    const t = setup()
    t.sync.add('v', 'viewer', false)
    await t.tick()
    t.os.text = 'a'
    await t.tick()
    t.os.text = 'b'
    await t.tick()
    expect(t.sent).toEqual([])
    t.sync.setFocused('v', true)
    await t.sync.idle()
    expect(t.sent).toEqual([['v', 'viewer', 'b']])
    t.sync.setFocused('v', false)
    t.sync.setFocused('v', true)
    await t.sync.idle()
    expect(t.sent).toHaveLength(1)
    t.os.text = 'c'
    await t.tick()
    expect(t.sent).toEqual([['v', 'viewer', 'b'], ['v', 'viewer', 'c']])
  })

  it('viewer: focus gain without a change sends nothing', async () => {
    const t = setup()
    t.sync.add('v', 'viewer', false)
    await t.sync.idle()
    t.sync.setFocused('v', true)
    await t.sync.idle()
    expect(t.sent).toEqual([])
  })

  it('never sends empty or oversized contents, and does not send them later either', async () => {
    const t = setup()
    t.sync.add('h', 'host', true)
    await t.sync.idle()
    t.os.text = ''
    await t.tick()
    t.os.text = 'x'.repeat(CLIPBOARD_MAX_BYTES + 1)
    await t.tick()
    t.os.text = 'ñ'.repeat(CLIPBOARD_MAX_BYTES / 2 + 1) // fewer characters, too many bytes
    await t.tick()
    expect(t.sent).toEqual([])
    const exact = 'y'.repeat(CLIPBOARD_MAX_BYTES)
    t.os.text = exact
    await t.tick()
    expect(t.sent).toEqual([['h', 'host', exact]])
  })

  it('never writes a remote content above 1 MiB of UTF-8, nor for a session that may not share', async () => {
    const t = setup()
    t.sync.add('h', 'host', true)
    await t.sync.idle()
    t.sync.applyRemote('h', '€'.repeat(400_000))
    t.sync.applyRemote('other', 'x')
    t.sync.applyRemote('h', 5 as never)
    await t.sync.idle()
    expect(t.os.writes).toEqual([])
    t.sync.remove('h')
    t.sync.applyRemote('h', 'late')
    await t.sync.idle()
    expect(t.os.writes).toEqual([])
  })

  it('a session removed while its text is queued gets nothing written', async () => {
    const t = setup()
    t.sync.add('h', 'host', true)
    t.sync.applyRemote('h', 'queued')
    t.sync.remove('h')
    await t.sync.idle()
    expect(t.os.writes).toEqual([])
  })

  it('read and write failures are reported and do not break the loop', async () => {
    const t = setup()
    t.sync.add('h', 'host', true)
    await t.sync.idle()
    t.os.failRead = true
    await t.tick()
    t.os.failRead = false
    t.os.failWrite = true
    t.sync.applyRemote('h', 'lost')
    await t.sync.idle()
    expect(t.errors).toEqual(['read', 'write'])
    t.os.failWrite = false
    t.os.text = 'next'
    await t.tick()
    expect(t.sent).toEqual([['h', 'host', 'next']])
  })

  it('a session added later starts in sync with the current content', async () => {
    const t = setup()
    t.sync.add('a', 'host', true)
    await t.sync.idle()
    t.os.text = 'new'
    t.sync.add('b', 'viewer', true)
    await t.tick()
    expect(t.sent).toEqual([['a', 'host', 'new']])
  })

  it('dispose stops everything', async () => {
    const t = setup()
    t.sync.add('h', 'host', true)
    t.sync.dispose()
    expect(t.timers.size).toBe(0)
    t.sync.add('h', 'host', true)
    t.sync.applyRemote('h', 'x')
    await t.sync.idle()
    expect(t.os.writes).toEqual([])
    expect(t.sync.active).toBe(false)
  })

  it('digest and byte helpers', () => {
    expect(clipboardDigest('a')).toBe(clipboardDigest('a'))
    expect(clipboardDigest('a')).not.toBe(clipboardDigest('b'))
    expect(clipboardBytes('ñ€')).toBe(5)
  })
})
