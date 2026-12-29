import { describe, expect, it, vi } from 'vitest'
import { createEmitter, type Emitter } from './emitter'

type Events = { change: [value: number, label: string]; closed: [] }

describe('createEmitter', () => {
  it('delivers typed arguments to every listener, in subscription order', () => {
    const emitter = createEmitter<Events>()
    const calls: string[] = []
    emitter.on('change', (value, label) => calls.push(`a:${value}:${label}`))
    emitter.on('change', (value) => calls.push(`b:${value}`))
    emitter.on('closed', () => calls.push('closed'))
    emitter.emit('change', 1, 'x')
    emitter.emit('closed')
    emitter.emit('change', 2, 'y')
    expect(calls).toEqual(['a:1:x', 'b:1', 'closed', 'a:2:y', 'b:2'])
  })

  it('on() returns an idempotent unsubscribe function; off() works too', () => {
    const emitter = createEmitter<Events>()
    const a = vi.fn()
    const b = vi.fn()
    const offA = emitter.on('change', a)
    emitter.on('change', b)
    expect(emitter.listenerCount('change')).toBe(2)
    offA()
    offA()
    emitter.off('change', b)
    emitter.off('closed', b) // never subscribed: no error
    expect(emitter.listenerCount('change')).toBe(0)
    emitter.emit('change', 1, 'x')
    expect(a).not.toHaveBeenCalled()
    expect(b).not.toHaveBeenCalled()
  })

  it('the same function subscribed twice is called once', () => {
    const emitter = createEmitter<Events>()
    const listener = vi.fn()
    emitter.on('closed', listener)
    emitter.on('closed', listener)
    emitter.emit('closed')
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('once() fires a single time and can be cancelled', () => {
    const emitter = createEmitter<Events>()
    const first = vi.fn()
    const never = vi.fn()
    emitter.once('change', first)
    const cancel = emitter.once('change', never)
    cancel()
    emitter.emit('change', 1, 'x')
    emitter.emit('change', 2, 'y')
    expect(first).toHaveBeenCalledTimes(1)
    expect(first).toHaveBeenCalledWith(1, 'x')
    expect(never).not.toHaveBeenCalled()
    expect(emitter.listenerCount('change')).toBe(0)
  })

  it('listeners may unsubscribe themselves or others, and subscribe new ones, during an emit', () => {
    const emitter = createEmitter<Events>()
    const calls: string[] = []
    const late = vi.fn()
    let offB: () => void = () => {}
    const offA = emitter.on('closed', () => {
      calls.push('a')
      offA()
      offB()
      emitter.on('closed', late)
    })
    offB = emitter.on('closed', () => calls.push('b'))
    emitter.emit('closed')
    expect(calls).toEqual(['a']) // b was removed before its turn
    expect(late).not.toHaveBeenCalled() // added during the emit: only from the next one
    emitter.emit('closed')
    expect(late).toHaveBeenCalledTimes(1)
  })

  it('a throwing listener does not stop the others; the error goes to the hook', () => {
    const errors: unknown[] = []
    const emitter = createEmitter<Events>((error) => errors.push(error))
    const after = vi.fn()
    emitter.on('closed', () => {
      throw new Error('boom')
    })
    emitter.on('closed', after)
    expect(() => emitter.emit('closed')).not.toThrow()
    expect(after).toHaveBeenCalledTimes(1)
    expect(errors).toHaveLength(1)
    expect((errors[0] as Error).message).toBe('boom')
  })

  it('clear() removes one event or everything', () => {
    const emitter = createEmitter<Events>()
    emitter.on('change', vi.fn())
    emitter.on('closed', vi.fn())
    emitter.clear('change')
    expect([emitter.listenerCount('change'), emitter.listenerCount('closed')]).toEqual([0, 1])
    emitter.clear()
    expect(emitter.listenerCount('closed')).toBe(0)
  })

  it('the controller is usable where only the read side is expected', () => {
    const controller = createEmitter<Events>()
    const readOnly: Emitter<Events> = controller
    const listener = vi.fn()
    readOnly.on('change', listener)
    controller.emit('change', 3, 'z')
    expect(listener).toHaveBeenCalledWith(3, 'z')
    // @ts-expect-error the read side cannot emit
    expect(readOnly.emit).toBeDefined()
  })
})
