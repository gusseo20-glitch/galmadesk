// The Windows backend has never run on Windows. What CAN be checked on Linux is checked here:
//  - koffi lays out INPUT / MOUSEINPUT / KEYBDINPUT exactly like the Win64 ABI (fixed-width fields only,
//    so the x86-64 SysV layout equals the Windows x64 one) and marshals a JS array of events into those
//    bytes (checked by letting libc memcpy copy what koffi passes for `GD_INPUT *`);
//  - the pure event builders produce the documented flags and coordinates;
//  - the class drives SendInput correctly against a recording fake of user32.
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'
import { DOM_CODE_MAP } from '@shared/keymap'
import type { KoffiModule } from './native'
import {
  buildButton, buildKey, buildLockToggle, buildMove, buildScroll, buildText, defineWinTypes,
  SIZEOF_INPUT_X64, WIN, Win32Backend, type User32, type WinInput
} from './win32-backend'

const koffi = createRequire(import.meta.url)('koffi') as KoffiModule
const onLinuxX64 = process.platform === 'linux' && process.arch === 'x64'

describe('INPUT struct layout (koffi, checked on the build machine)', () => {
  it.runIf(process.arch === 'x64' || process.arch === 'arm64')('matches the Win64 ABI', () => {
    const T = defineWinTypes(koffi)
    expect(koffi.sizeof(T.INPUT)).toBe(SIZEOF_INPUT_X64)
    expect(koffi.sizeof(T.MOUSEINPUT)).toBe(32)
    expect(koffi.sizeof(T.KEYBDINPUT)).toBe(24)
    expect(koffi.sizeof(T.HARDWAREINPUT)).toBe(8)
    expect(koffi.offsetof(T.INPUT, 'u')).toBe(8)
    expect(koffi.offsetof(T.MOUSEINPUT, 'mouseData')).toBe(8)
    expect(koffi.offsetof(T.MOUSEINPUT, 'dwFlags')).toBe(12)
    expect(koffi.offsetof(T.MOUSEINPUT, 'dwExtraInfo')).toBe(24)
    expect(koffi.offsetof(T.KEYBDINPUT, 'wScan')).toBe(2)
    expect(koffi.offsetof(T.KEYBDINPUT, 'dwFlags')).toBe(4)
    expect(koffi.offsetof(T.KEYBDINPUT, 'dwExtraInfo')).toBe(16)
    expect(defineWinTypes(koffi)).toBe(T) // defined once per koffi instance
  })

  it.runIf(onLinuxX64)('marshals an array of events into the expected bytes', () => {
    defineWinTypes(koffi)
    const libc = koffi.load('libc.so.6')
    const memcpy = libc.func('void *memcpy(_Out_ uint8 *dst, GD_INPUT *src, size_t n)') as (dst: Uint8Array, src: WinInput[], n: number) => unknown
    const key = buildKey(DOM_CODE_MAP.ArrowUp, true)
    const events = [key as WinInput, buildMove(100, 50, { x: -1920, y: 0, w: 3840, h: 1080 }), ...buildScroll(0, 120), buildButton('forward', true, false)]
    const buf = Buffer.alloc(SIZEOF_INPUT_X64 * events.length)
    memcpy(buf, events, buf.length)
    const at = (i: number, off: number): number => i * SIZEOF_INPUT_X64 + off
    // key: ArrowUp = E0 48 -> SCANCODE | EXTENDEDKEY
    expect([buf.readUInt32LE(at(0, 0)), buf.readUInt16LE(at(0, 8)), buf.readUInt16LE(at(0, 10)), buf.readUInt32LE(at(0, 12))]).toEqual([1, 0, 0x48, 0x8 | 0x1])
    // absolute move over the whole virtual desktop
    expect([buf.readUInt32LE(at(1, 0)), buf.readInt32LE(at(1, 8)), buf.readInt32LE(at(1, 12)), buf.readInt32LE(at(1, 16)), buf.readUInt32LE(at(1, 20))]).toEqual([
      0, Math.trunc((2020 * 65535) / 3839), Math.trunc((50 * 65535) / 1079), 0, 0x8000 | 0x4000 | 0x1
    ])
    // +dy (down) => negative WHEEL
    expect([buf.readUInt32LE(at(2, 0)), buf.readInt32LE(at(2, 16)), buf.readUInt32LE(at(2, 20))]).toEqual([0, -120, 0x0800])
    // X button 2
    expect([buf.readInt32LE(at(3, 16)), buf.readUInt32LE(at(3, 20))]).toEqual([2, 0x0080])
  })
})

describe('constants', () => {
  it('have the values of the Windows headers', () => {
    expect(WIN).toMatchObject({
      INPUT_MOUSE: 0, INPUT_KEYBOARD: 1,
      MOUSEEVENTF_MOVE: 1, MOUSEEVENTF_LEFTDOWN: 2, MOUSEEVENTF_LEFTUP: 4, MOUSEEVENTF_RIGHTDOWN: 8, MOUSEEVENTF_RIGHTUP: 16,
      MOUSEEVENTF_MIDDLEDOWN: 32, MOUSEEVENTF_MIDDLEUP: 64, MOUSEEVENTF_XDOWN: 128, MOUSEEVENTF_XUP: 256,
      MOUSEEVENTF_WHEEL: 2048, MOUSEEVENTF_HWHEEL: 4096, MOUSEEVENTF_VIRTUALDESK: 16384, MOUSEEVENTF_ABSOLUTE: 32768,
      KEYEVENTF_EXTENDEDKEY: 1, KEYEVENTF_KEYUP: 2, KEYEVENTF_UNICODE: 4, KEYEVENTF_SCANCODE: 8,
      XBUTTON1: 1, XBUTTON2: 2, SM_SWAPBUTTON: 23, SM_XVIRTUALSCREEN: 76, SM_YVIRTUALSCREEN: 77, SM_CXVIRTUALSCREEN: 78, SM_CYVIRTUALSCREEN: 79,
      VK_TAB: 9, VK_RETURN: 13, VK_CAPITAL: 20, VK_NUMLOCK: 144
    })
  })
})

const mi = (e: WinInput) => (e.type === 0 ? e.u.mi : null)
const ki = (e: WinInput | null) => (e && e.type === 1 ? e.u.ki : null)

describe('builders', () => {
  it('buildMove normalises over the virtual desktop and clamps', () => {
    const vs = { x: 0, y: 0, w: 1920, h: 1080 }
    expect(mi(buildMove(0, 0, vs))).toMatchObject({ dx: 0, dy: 0, dwFlags: 0xc001 })
    expect(mi(buildMove(1919, 1079, vs))).toMatchObject({ dx: 65535, dy: 65535 })
    expect(mi(buildMove(5000, -9, vs))).toMatchObject({ dx: 65535, dy: 0 })
    // negative origin (a monitor left of the primary one)
    const wide = { x: -2560, y: -200, w: 2560 + 1920, h: 1440 }
    expect(mi(buildMove(-2560, -200, wide))).toMatchObject({ dx: 0, dy: 0 })
    expect(mi(buildMove(0, 0, wide))).toMatchObject({ dx: Math.trunc((2560 * 65535) / 4479), dy: Math.trunc((200 * 65535) / 1439) })
    expect(mi(buildMove(10, 10, { x: 0, y: 0, w: 1, h: 1 }))).toMatchObject({ dx: 0, dy: 0 })
  })

  it('buildButton maps every button and undoes swapped buttons', () => {
    expect(mi(buildButton('left', true, false))?.dwFlags).toBe(0x0002)
    expect(mi(buildButton('left', false, false))?.dwFlags).toBe(0x0004)
    expect(mi(buildButton('right', true, false))?.dwFlags).toBe(0x0008)
    expect(mi(buildButton('right', false, false))?.dwFlags).toBe(0x0010)
    expect(mi(buildButton('middle', true, false))?.dwFlags).toBe(0x0020)
    expect(mi(buildButton('middle', false, false))?.dwFlags).toBe(0x0040)
    expect(mi(buildButton('back', true, false))).toMatchObject({ mouseData: 1, dwFlags: 0x0080 })
    expect(mi(buildButton('forward', false, false))).toEqual({ dx: 0, dy: 0, mouseData: 2, dwFlags: 0x0100, time: 0, dwExtraInfo: 0 })
    expect(mi(buildButton('left', true, true))?.dwFlags).toBe(0x0008) // swapped: inject RIGHTDOWN
    expect(mi(buildButton('right', false, true))?.dwFlags).toBe(0x0004)
    expect(mi(buildButton('middle', true, true))?.dwFlags).toBe(0x0020)
    expect(() => buildButton('nope' as never, true, false)).toThrow(RangeError)
  })

  it('buildScroll: +dy is down (negative WHEEL), +dx is right (positive HWHEEL)', () => {
    expect(buildScroll(0, 0)).toEqual([])
    expect(buildScroll(0, 120).map(mi)).toEqual([{ dx: 0, dy: 0, mouseData: -120, dwFlags: 0x0800, time: 0, dwExtraInfo: 0 }])
    expect(buildScroll(-240, 0).map(mi)).toEqual([{ dx: 0, dy: 0, mouseData: -240, dwFlags: 0x1000, time: 0, dwExtraInfo: 0 }])
    expect(buildScroll(120, -360).map((e) => mi(e)?.mouseData)).toEqual([360, 120]) // vertical first
  })

  it('buildKey uses scancodes with the extended flag from the DOM code table', () => {
    expect(ki(buildKey(DOM_CODE_MAP.KeyA, true))).toMatchObject({ wVk: 0, wScan: 0x1e, dwFlags: 0x8 })
    expect(ki(buildKey(DOM_CODE_MAP.KeyA, false))?.dwFlags).toBe(0x8 | 0x2)
    expect(ki(buildKey(DOM_CODE_MAP.NumpadEnter, true))).toMatchObject({ wScan: 0x1c, dwFlags: 0x8 | 0x1 })
    expect(ki(buildKey(DOM_CODE_MAP.Enter, true))).toMatchObject({ wScan: 0x1c, dwFlags: 0x8 })
    expect(ki(buildKey(DOM_CODE_MAP.ControlRight, false))?.dwFlags).toBe(0x8 | 0x1 | 0x2)
    expect(ki(buildKey(DOM_CODE_MAP.MetaLeft, true))).toMatchObject({ wScan: 0x5b, dwFlags: 0x8 | 0x1 })
    expect(buildKey(DOM_CODE_MAP.Fn, true)).toBeNull()
    expect(buildKey(undefined, true)).toBeNull()
  })

  it('buildText sends UTF-16 units as KEYEVENTF_UNICODE pairs, Return and Tab as keys', () => {
    const { events, typed, skipped } = buildText('a😀\r\n\t\u0007')
    expect(events.map((e) => [ki(e)?.wVk, ki(e)?.wScan.toString(16), ki(e)?.dwFlags])).toEqual([
      [0, '61', 4], [0, '61', 6],
      [0, 'd83d', 4], [0, 'd83d', 6], [0, 'de00', 4], [0, 'de00', 6],
      [0x0d, '0', 0], [0x0d, '0', 2],
      [0x09, '0', 0], [0x09, '0', 2]
    ])
    expect(typed).toBe(5)
    expect(skipped).toBe(1)
  })

  it('buildLockToggle taps only the locks that differ', () => {
    expect(buildLockToggle({ capsLock: false, numLock: true }, { capsLock: false, numLock: true })).toEqual([])
    expect(buildLockToggle({ capsLock: false, numLock: true }, {})).toEqual([])
    expect(buildLockToggle({ capsLock: false, numLock: true }, { capsLock: true }).map((e) => [ki(e)?.wVk, ki(e)?.dwFlags])).toEqual([[0x14, 0], [0x14, 2]])
    expect(buildLockToggle({ capsLock: true, numLock: true }, { capsLock: false, numLock: false }).map((e) => ki(e)?.wVk)).toEqual([0x14, 0x14, 0x90, 0x90])
  })
})

function fakeUser32(metrics: Record<number, number> = {}, accept = true) {
  const sent: WinInput[][] = []
  const user32: User32 = {
    SendInput: (count, events, cb) => {
      expect(cb).toBe(SIZEOF_INPUT_X64)
      expect(events.length).toBe(count)
      sent.push(events)
      return accept ? count : 0
    },
    GetSystemMetrics: (i) => metrics[i] ?? 0,
    GetKeyState: (vk) => (vk === WIN.VK_CAPITAL ? 1 : 0)
  }
  return { user32, sent }
}

describe('Win32Backend against a fake user32 (never run on Windows)', () => {
  const metrics = { [WIN.SM_XVIRTUALSCREEN]: 0, [WIN.SM_YVIRTUALSCREEN]: 0, [WIN.SM_CXVIRTUALSCREEN]: 1920, [WIN.SM_CYVIRTUALSCREEN]: 1080 }

  it('fails construction when the SendInput self-test is refused', () => {
    expect(() => new Win32Backend({ user32: fakeUser32({}, false).user32 })).toThrow(/self-test/)
  })

  it('injects moves, buttons, wheel and keys and releases what it holds', async () => {
    const { user32, sent } = fakeUser32(metrics)
    const backend = new Win32Backend({ user32 })
    expect(backend.name).toBe('koffi-win32')
    expect(sent).toHaveLength(1) // self-test
    backend.moveTo(1919, 0)
    expect(mi(sent[1]![0]!)).toMatchObject({ dx: 65535, dy: 0 })
    expect(backend.button('left', true)).toBe(true)
    expect(backend.key('KeyA', true)).toBe(true)
    expect(backend.key('KeyA', true)).toBe(true) // repeats are re-injected on Windows
    expect(backend.key('ShiftLeft', true)).toBe(true)
    expect(backend.key('Fn', true)).toBe(false)
    expect(backend.key('__proto__', true)).toBe(false)
    backend.scroll(0, 120)
    const before = sent.length
    backend.releaseAll()
    const released = sent.slice(before).flat()
    expect(released.map((e) => (e.type === 0 ? e.u.mi.dwFlags : e.u.ki.dwFlags))).toEqual([0x0004, 0x8 | 0x2, 0x8 | 0x2])
    backend.releaseAll()
    expect(sent.slice(before).flat()).toHaveLength(3) // idempotent
    expect(await backend.typeText('hé\n')).toEqual({ typed: 3, skipped: 0 })
    expect(backend.lockState()).toEqual({ capsLock: true, numLock: false })
    backend.setLockState({ capsLock: false, numLock: false })
    expect(sent.at(-1)?.map((e) => ki(e)?.wVk)).toEqual([0x14, 0x14])
    backend.close()
    const after = sent.length
    backend.moveTo(1, 1)
    expect(backend.key('KeyA', true)).toBe(false)
    expect(sent.length).toBe(after)
  })

  it('undoes swapped mouse buttons', () => {
    const { user32, sent } = fakeUser32({ ...metrics, [WIN.SM_SWAPBUTTON]: 1 })
    const backend = new Win32Backend({ user32 })
    backend.button('left', true)
    expect(mi(sent.at(-1)![0]!)?.dwFlags).toBe(0x0008)
    backend.releaseAll()
    expect(mi(sent.at(-1)![0]!)?.dwFlags).toBe(0x0010)
  })

  it('splits long text into batches', async () => {
    const { user32, sent } = fakeUser32(metrics)
    const backend = new Win32Backend({ user32 })
    await backend.typeText('x'.repeat(300))
    expect(sent.slice(1).map((batch) => batch.length)).toEqual([256, 256, 88])
  })
})
