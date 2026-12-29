import { describe, expect, it } from 'vitest'
import { DOM_CODE_MAP, DOM_CODES, isDomCode, isModifierCode, macKeycode, nativeKey, winScancode, x11Keycode } from './index'

describe('DOM code keymap', () => {
  it('knows the usual keys with the well-known native codes', () => {
    // X11 keycode = evdev + 8; Windows = set-1 scancode; macOS = kVK_*; USB = HID usage page 7
    expect(nativeKey('KeyA')).toMatchObject({ usb: 0x070004, x11: 38, win: 0x1e, winExt: false, mac: 0x00 })
    expect(nativeKey('Enter')).toMatchObject({ x11: 36, win: 0x1c, winExt: false, mac: 0x24 })
    expect(nativeKey('Escape')).toMatchObject({ x11: 9, win: 0x01, mac: 0x35 })
    expect(nativeKey('Space')).toMatchObject({ x11: 65, win: 0x39, mac: 0x31 })
    expect(nativeKey('ShiftLeft')).toMatchObject({ x11: 50, win: 0x2a, winExt: false })
    expect(nativeKey('F1')).toMatchObject({ x11: 67, win: 0x3b })
    expect(nativeKey('Digit1')).toMatchObject({ x11: 10, win: 0x02 })
  })

  it('marks extended keys on Windows (right-hand modifiers, arrows, numpad enter)', () => {
    expect(winScancode('ControlLeft')).toEqual({ scancode: 0x1d, extended: false })
    expect(winScancode('ControlRight')).toEqual({ scancode: 0x1d, extended: true })
    expect(winScancode('AltRight')).toEqual({ scancode: 0x38, extended: true })
    expect(winScancode('ArrowLeft')).toEqual({ scancode: 0x4b, extended: true })
    expect(winScancode('Numpad4')).toEqual({ scancode: 0x4b, extended: false })
    expect(winScancode('NumpadEnter')).toEqual({ scancode: 0x1c, extended: true })
    expect(winScancode('Delete')).toEqual({ scancode: 0x53, extended: true })
  })

  it('accessors return null / undefined for unknown codes and never read the prototype', () => {
    expect(nativeKey('NoSuchKey')).toBeUndefined()
    expect(nativeKey('toString')).toBeUndefined()
    expect(nativeKey('__proto__')).toBeUndefined()
    expect(x11Keycode('constructor')).toBeNull()
    expect(winScancode('hasOwnProperty')).toBeNull()
    expect(macKeycode('')).toBeNull()
    expect(isDomCode('KeyA')).toBe(true)
    expect(isDomCode('keya')).toBe(false)
    expect(isDomCode(42)).toBe(false)
  })

  it('x11Keycode only yields keycodes XTest can inject (8..255)', () => {
    expect(x11Keycode('KeyQ')).toBe(24)
    expect(x11Keycode('ArrowUp')).toBe(111)
    expect(x11Keycode('Hyper')).toBeNull() // no native key at all
    for (const code of DOM_CODES) {
      const kc = x11Keycode(code)
      if (kc !== null) {
        expect(kc).toBeGreaterThanOrEqual(8)
        expect(kc).toBeLessThanOrEqual(255)
      }
    }
  })

  it('table shape: plenty of codes, unique USB usages, all alphanumerics injectable everywhere', () => {
    expect(DOM_CODES.length).toBeGreaterThan(150)
    const usb = DOM_CODES.map((c) => DOM_CODE_MAP[c].usb)
    expect(new Set(usb).size).toBe(usb.length)
    const alnum = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map((l) => `Key${l}`).concat([...'0123456789'].map((d) => `Digit${d}`))
    for (const code of alnum) {
      expect(x11Keycode(code), code).not.toBeNull()
      expect(winScancode(code), code).not.toBeNull()
      expect(macKeycode(code), code).not.toBeNull()
    }
  })

  it('isModifierCode', () => {
    expect(isModifierCode('ControlLeft')).toBe(true)
    expect(isModifierCode('MetaRight')).toBe(true)
    expect(isModifierCode('KeyA')).toBe(false)
  })
})
