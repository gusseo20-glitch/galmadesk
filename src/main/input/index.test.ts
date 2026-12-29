import { describe, expect, it, vi } from 'vitest'
import { createInputInjector, MAX_SCROLL_DELTA, MAX_TEXT_LENGTH, parseBackendChoice, selectBackend, wrapBackend } from './index'
import type { InjectorBackend, TypeTextResult } from './types'
import { keysymForCodePoint } from './x11-backend'

function fakeBackend(name = 'fake'): InjectorBackend & { calls: unknown[][] } {
  const calls: unknown[][] = []
  return {
    name,
    calls,
    moveTo: (x, y) => { calls.push(['moveTo', x, y]) },
    button: (b, down) => { calls.push(['button', b, down]); return b !== 'back' },
    scroll: (dx, dy) => { calls.push(['scroll', dx, dy]) },
    key: (code, down) => { calls.push(['key', code, down]); return true },
    typeText: async (text): Promise<TypeTextResult> => {
      calls.push(['text:start', text])
      await new Promise((r) => setTimeout(r, text === 'slow' ? 20 : 1))
      calls.push(['text:end', text])
      if (text === 'boom') throw new Error('boom')
      return { typed: text.length, skipped: 0 }
    },
    releaseAll: () => { calls.push(['releaseAll']) },
    close: () => { calls.push(['close']) },
    displaysChanged: () => { calls.push(['displaysChanged']) }
  }
}

describe('parseBackendChoice', () => {
  it('accepts the three values and treats anything else as auto', () => {
    expect(parseBackendChoice('koffi')).toBe('koffi')
    expect(parseBackendChoice('robotjs')).toBe('robotjs')
    expect(parseBackendChoice('auto')).toBe('auto')
    expect(parseBackendChoice(undefined)).toBe('auto')
    expect(parseBackendChoice('KOFFI')).toBe('auto')
    expect(parseBackendChoice(7)).toBe('auto')
  })
})

describe('selectBackend', () => {
  const koffi = fakeBackend('koffi-fake')
  const robot = fakeBackend('robotjs')

  it('auto prefers koffi', () => {
    const backend = selectBackend({ env: {}, backendFactories: { koffi: () => koffi, robotjs: () => robot } })
    expect(backend).toBe(koffi)
  })

  it('auto falls back to robotjs and warns once with the reason', () => {
    const onWarning = vi.fn()
    const backend = selectBackend({ env: {}, onWarning, backendFactories: { koffi: () => { throw new Error('no libXtst') }, robotjs: () => robot } })
    expect(backend).toBe(robot)
    expect(onWarning).toHaveBeenCalledExactlyOnceWith('falling back to robotjs (koffi backend: no libXtst)')
  })

  it('auto falls back when the platform has no koffi backend', () => {
    const onWarning = vi.fn()
    expect(selectBackend({ env: {}, platform: 'freebsd', onWarning, backendFactories: { robotjs: () => robot } })).toBe(robot)
    expect(onWarning.mock.calls[0]?.[0]).toMatch(/not available on freebsd/)
  })

  it('koffi never falls back', () => {
    const robotjs = vi.fn(() => robot)
    expect(() => selectBackend({ backend: 'koffi', backendFactories: { koffi: () => { throw new Error('nope') }, robotjs } })).toThrow(/no input backend available: koffi backend: nope/)
    expect(robotjs).not.toHaveBeenCalled()
  })

  it('robotjs skips koffi', () => {
    const koffiFactory = vi.fn(() => koffi)
    expect(selectBackend({ backend: 'robotjs', backendFactories: { koffi: koffiFactory, robotjs: () => robot } })).toBe(robot)
    expect(koffiFactory).not.toHaveBeenCalled()
  })

  it('reads GALMADESK_INPUT_BACKEND, and the option wins over it', () => {
    const factories = { koffi: () => koffi, robotjs: () => robot }
    expect(selectBackend({ env: { GALMADESK_INPUT_BACKEND: 'robotjs' }, backendFactories: factories })).toBe(robot)
    expect(selectBackend({ env: { GALMADESK_INPUT_BACKEND: 'robotjs' }, backend: 'koffi', backendFactories: factories })).toBe(koffi)
    expect(selectBackend({ env: { GALMADESK_INPUT_BACKEND: 'bogus' }, backendFactories: factories })).toBe(koffi)
  })

  it('reports every failure when nothing loads', () => {
    expect(() => selectBackend({ env: {}, backendFactories: { koffi: () => { throw new Error('a') }, robotjs: () => { throw new Error('b') } } })).toThrow(
      'no input backend available: koffi backend: a; robotjs backend: b'
    )
  })

  it('passes platform, display and keymap to the factories', () => {
    const koffiFactory = vi.fn((_ctx: unknown) => koffi)
    selectBackend({ env: {}, platform: 'linux', display: ':5', backendFactories: { koffi: koffiFactory } })
    expect(koffiFactory.mock.calls[0]?.[0]).toMatchObject({ platform: 'linux', display: ':5' })
  })

  it('the real win32 / darwin koffi backends cannot load on this machine and auto falls back', () => {
    if (process.platform !== 'linux') return
    const onWarning = vi.fn()
    for (const platform of ['win32', 'darwin'] as const) {
      const backend = selectBackend({ env: {}, platform, onWarning, backendFactories: { robotjs: () => robot } })
      expect(backend).toBe(robot)
    }
    expect(onWarning).toHaveBeenCalledTimes(2)
  })
})

describe('wrapBackend (argument validation: values come from the network)', () => {
  it('validates numbers and buttons before the backend is touched', () => {
    const backend = fakeBackend()
    const inj = wrapBackend(backend)
    expect(inj.backendName).toBe('fake')
    expect(() => inj.moveTo(NaN, 1)).toThrow(TypeError)
    expect(() => inj.moveTo('1' as never, 1)).toThrow(/finite/)
    expect(() => inj.scroll(Infinity, 0)).toThrow(/finite/)
    expect(() => inj.button('nope' as never, true)).toThrow(RangeError)
    expect(() => inj.button('toString' as never, true)).toThrow(/unknown button/)
    expect(backend.calls).toEqual([])
    inj.moveTo(1.5, 2)
    expect(inj.button('left', 1 as never)).toBe(true)
    expect(inj.button('back', false)).toBe(false) // the backend has no such button
    inj.scroll(1e9, -1e9)
    expect(backend.calls).toEqual([['moveTo', 1.5, 2], ['button', 'left', true], ['button', 'back', false], ['scroll', MAX_SCROLL_DELTA, -MAX_SCROLL_DELTA]])
  })

  it('only forwards known DOM codes', () => {
    const backend = fakeBackend()
    const inj = wrapBackend(backend)
    expect([inj.key('NoSuchCode', true), inj.key('', true), inj.key('__proto__', true), inj.key('toString', true), inj.key(42 as never, true)]).toEqual([false, false, false, false, false])
    expect(backend.calls).toEqual([])
    expect(inj.key('KeyA', true)).toBe(true)
    expect(backend.calls).toEqual([['key', 'KeyA', true]])
  })

  it('serialises typeText calls in call order, also after a failure', async () => {
    const backend = fakeBackend()
    const inj = wrapBackend(backend)
    const results = await Promise.allSettled([inj.typeText('slow'), inj.typeText('boom'), inj.typeText('c')])
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled'])
    expect(backend.calls.map((c) => c.join(' '))).toEqual(['text:start slow', 'text:end slow', 'text:start boom', 'text:end boom', 'text:start c', 'text:end c'])
  })

  it('rejects bad text arguments', async () => {
    const inj = wrapBackend(fakeBackend())
    await expect(inj.typeText(123 as never)).rejects.toThrow(/string/)
    await expect(inj.typeText('x'.repeat(MAX_TEXT_LENGTH + 1))).rejects.toThrow(/longer/)
    await expect(inj.typeText('x'.repeat(MAX_TEXT_LENGTH))).resolves.toEqual({ typed: MAX_TEXT_LENGTH, skipped: 0 })
  })

  it('close is idempotent and nothing reaches the backend afterwards', async () => {
    const backend = fakeBackend()
    const inj = wrapBackend(backend)
    inj.displaysChanged()
    inj.close()
    inj.close()
    inj.moveTo(1, 1)
    inj.scroll(0, 120)
    inj.releaseAll()
    inj.displaysChanged()
    expect(inj.button('left', true)).toBe(false)
    expect(inj.key('KeyA', true)).toBe(false)
    await expect(inj.typeText('late')).resolves.toEqual({ typed: 0, skipped: 0 })
    expect(backend.calls).toEqual([['displaysChanged'], ['close']])
  })

  it('createInputInjector wires selection and wrapping', () => {
    const backend = fakeBackend('koffi-fake')
    const inj = createInputInjector({ env: {}, backendFactories: { koffi: () => backend } })
    expect(inj.backendName).toBe('koffi-fake')
    expect(inj.backend).toBe(backend)
  })
})

describe('keysymForCodePoint (X11)', () => {
  it('follows the Latin-1 / Unicode keysym rule and refuses what cannot be typed', () => {
    expect(keysymForCodePoint(0x41)).toBe(0x41)
    expect(keysymForCodePoint(0xf1)).toBe(0xf1)
    expect(keysymForCodePoint(0x20ac)).toBe(0x010020ac)
    expect(keysymForCodePoint(0x1f600)).toBe(0x0101f600)
    expect(keysymForCodePoint(0x100)).toBe(0x01000100)
    for (const cp of [0, 0x1f, 0x7f, 0x9f, 0xd800, 0xdfff, 0x110000]) expect(keysymForCodePoint(cp)).toBe(0)
  })
})
