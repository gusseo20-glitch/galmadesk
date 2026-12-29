/**
 * Windows input backend: koffi -> user32!SendInput.
 *
 * !!! NEVER EXECUTED ON WINDOWS. Written from primary sources; on Linux only the struct layout, the
 * !!! marshalling of an INPUT array and the pure event builders are checked (win32-backend.test.ts).
 *
 * Sources checked for this file:
 *   - struct definitions and the SendInput call form: koffi's own example (node_modules/koffi/doc/composites.md,
 *     "Win32 example"); INPUT_MOUSE/INPUT_KEYBOARD, KEYEVENTF_KEYUP, KEYEVENTF_SCANCODE values from the same file;
 *   - MOUSEEVENTF_* and XBUTTON1/2 values, wheel sign conventions: Microsoft's MOUSEINPUT reference page;
 *   - KEYEVENTF_EXTENDEDKEY/UNICODE, SM_* indices, VK_* values: the pywin32 `win32con` stubs (generated from
 *     the SDK headers) - a secondary source, re-check against WinUser.h on the first run on Windows;
 *   - semantics (scancode keys + extended flag, KEYEVENTF_UNICODE text, ABSOLUTE|VIRTUALDESK moves, X buttons,
 *     SM_SWAPBUTTON): the behaviour documented for SendInput and used by other remote-desktop hosts.
 *
 * Known platform limits (documented to users): no injection into elevated windows, UAC prompts or the
 * lock screen (UIPI), no Ctrl+Alt+Del.
 */
import { DOM_CODE_MAP } from '@shared/keymap'
import { loadKoffi, type KoffiModule, type NativeRequire } from './native'
import type { InjectorBackend, Keymap, LockState, MouseButtonName, TypeTextResult } from './types'

export const WIN = Object.freeze({
  INPUT_MOUSE: 0,
  INPUT_KEYBOARD: 1,
  MOUSEEVENTF_MOVE: 0x0001,
  MOUSEEVENTF_LEFTDOWN: 0x0002,
  MOUSEEVENTF_LEFTUP: 0x0004,
  MOUSEEVENTF_RIGHTDOWN: 0x0008,
  MOUSEEVENTF_RIGHTUP: 0x0010,
  MOUSEEVENTF_MIDDLEDOWN: 0x0020,
  MOUSEEVENTF_MIDDLEUP: 0x0040,
  MOUSEEVENTF_XDOWN: 0x0080,
  MOUSEEVENTF_XUP: 0x0100,
  MOUSEEVENTF_WHEEL: 0x0800,
  MOUSEEVENTF_HWHEEL: 0x1000,
  MOUSEEVENTF_VIRTUALDESK: 0x4000,
  MOUSEEVENTF_ABSOLUTE: 0x8000,
  KEYEVENTF_EXTENDEDKEY: 0x0001,
  KEYEVENTF_KEYUP: 0x0002,
  KEYEVENTF_UNICODE: 0x0004,
  KEYEVENTF_SCANCODE: 0x0008,
  XBUTTON1: 1,
  XBUTTON2: 2,
  SM_SWAPBUTTON: 23,
  SM_XVIRTUALSCREEN: 76,
  SM_YVIRTUALSCREEN: 77,
  SM_CXVIRTUALSCREEN: 78,
  SM_CYVIRTUALSCREEN: 79,
  VK_TAB: 0x09,
  VK_RETURN: 0x0d,
  VK_CAPITAL: 0x14,
  VK_NUMLOCK: 0x90
})

/** sizeof(INPUT) on 64-bit Windows; 28 on 32-bit. */
export const SIZEOF_INPUT_X64 = 40
/** Events per SendInput call when typing text. */
const TEXT_BATCH = 256

export interface MouseInput {
  dx: number
  dy: number
  mouseData: number
  dwFlags: number
  time: 0
  dwExtraInfo: 0
}
export interface KeybdInput {
  wVk: number
  wScan: number
  dwFlags: number
  time: 0
  dwExtraInfo: 0
}
export type WinInput = { type: 0; u: { mi: MouseInput } } | { type: 1; u: { ki: KeybdInput } }

export interface WinTypes {
  MOUSEINPUT: unknown
  KEYBDINPUT: unknown
  HARDWAREINPUT: unknown
  INPUT: unknown
}

// koffi type names are process-global: define once per koffi instance.
const typeCache = new WeakMap<object, WinTypes>()

/** Type definitions only (no DLL), usable on any OS to check the layout. LONG/DWORD are 32-bit on
 *  Windows; fixed-width names keep the layout identical when checked on Linux. */
export function defineWinTypes(koffi: KoffiModule): WinTypes {
  const cached = typeCache.get(koffi)
  if (cached) return cached
  const MOUSEINPUT = koffi.struct('GD_MOUSEINPUT', {
    dx: 'int32', dy: 'int32', mouseData: 'int32', dwFlags: 'uint32', time: 'uint32', dwExtraInfo: 'uintptr_t'
  })
  const KEYBDINPUT = koffi.struct('GD_KEYBDINPUT', {
    wVk: 'uint16', wScan: 'uint16', dwFlags: 'uint32', time: 'uint32', dwExtraInfo: 'uintptr_t'
  })
  const HARDWAREINPUT = koffi.struct('GD_HARDWAREINPUT', { uMsg: 'uint32', wParamL: 'uint16', wParamH: 'uint16' })
  const INPUT = koffi.struct('GD_INPUT', {
    type: 'uint32',
    u: koffi.union('GD_INPUT_U', { mi: MOUSEINPUT, ki: KEYBDINPUT, hi: HARDWAREINPUT })
  })
  const types = { MOUSEINPUT, KEYBDINPUT, HARDWAREINPUT, INPUT }
  typeCache.set(koffi, types)
  return types
}

// ---- pure event builders ----------------------------------------------------------------------

const mouse = (dx: number, dy: number, mouseData: number, dwFlags: number): WinInput => ({
  type: WIN.INPUT_MOUSE,
  u: { mi: { dx, dy, mouseData, dwFlags, time: 0, dwExtraInfo: 0 } }
})
const keybd = (wVk: number, wScan: number, dwFlags: number): WinInput => ({
  type: WIN.INPUT_KEYBOARD,
  u: { ki: { wVk, wScan, dwFlags, time: 0, dwExtraInfo: 0 } }
})

export interface VirtualScreen {
  /** SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN */
  x: number
  y: number
  w: number
  h: number
}

/** x,y: physical pixels in virtual-desktop coordinates. The result is normalised to 0..65535 over the
 *  whole virtual desktop (MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK). */
export function buildMove(x: number, y: number, vs: VirtualScreen): WinInput {
  const cx = Math.max(0, Math.min(vs.w - 1, Math.round(x) - vs.x))
  const cy = Math.max(0, Math.min(vs.h - 1, Math.round(y) - vs.y))
  const ax = vs.w > 1 ? Math.trunc((cx * 65535) / (vs.w - 1)) : 0
  const ay = vs.h > 1 ? Math.trunc((cy * 65535) / (vs.h - 1)) : 0
  return mouse(ax, ay, 0, WIN.MOUSEEVENTF_MOVE | WIN.MOUSEEVENTF_ABSOLUTE | WIN.MOUSEEVENTF_VIRTUALDESK)
}

/** `swapped` = GetSystemMetrics(SM_SWAPBUTTON) != 0: SendInput events go through the swap, so it is undone here. */
export function buildButton(button: MouseButtonName, down: boolean, swapped: boolean): WinInput {
  let b = button
  if (swapped && b === 'left') b = 'right'
  else if (swapped && b === 'right') b = 'left'
  switch (b) {
    case 'left': return mouse(0, 0, 0, down ? WIN.MOUSEEVENTF_LEFTDOWN : WIN.MOUSEEVENTF_LEFTUP)
    case 'right': return mouse(0, 0, 0, down ? WIN.MOUSEEVENTF_RIGHTDOWN : WIN.MOUSEEVENTF_RIGHTUP)
    case 'middle': return mouse(0, 0, 0, down ? WIN.MOUSEEVENTF_MIDDLEDOWN : WIN.MOUSEEVENTF_MIDDLEUP)
    case 'back': return mouse(0, 0, WIN.XBUTTON1, down ? WIN.MOUSEEVENTF_XDOWN : WIN.MOUSEEVENTF_XUP)
    case 'forward': return mouse(0, 0, WIN.XBUTTON2, down ? WIN.MOUSEEVENTF_XDOWN : WIN.MOUSEEVENTF_XUP)
    default: throw new RangeError(`unknown mouse button: ${String(button)}`)
  }
}

/** dx,dy in WHEEL_DELTA units, +dy = down, +dx = right. Windows: +WHEEL = away from the user (up), +HWHEEL = right. */
export function buildScroll(dx: number, dy: number): WinInput[] {
  const out: WinInput[] = []
  const vy = Math.round(dy)
  const vx = Math.round(dx)
  if (vy) out.push(mouse(0, 0, -vy, WIN.MOUSEEVENTF_WHEEL))
  if (vx) out.push(mouse(0, 0, vx, WIN.MOUSEEVENTF_HWHEEL))
  return out
}

/** Scancode injection: the host's active layout decides the character. null = no native key. */
export function buildKey(entry: { win: number | null; winExt: boolean } | undefined, down: boolean): WinInput | null {
  if (!entry || entry.win === null) return null
  return keybd(
    0,
    entry.win,
    WIN.KEYEVENTF_SCANCODE | (entry.winExt ? WIN.KEYEVENTF_EXTENDEDKEY : 0) | (down ? 0 : WIN.KEYEVENTF_KEYUP)
  )
}

/** One down+up pair per UTF-16 code unit (a surrogate pair = two pairs); '\n' -> VK_RETURN,
 *  '\t' -> VK_TAB, '\r' and other control characters are dropped. */
export function buildText(text: string): { events: WinInput[]; typed: number; skipped: number } {
  const events: WinInput[] = []
  let typed = 0
  let skipped = 0
  for (let i = 0; i < text.length; i++) {
    const u = text.charCodeAt(i)
    if (u === 0x0d) continue
    if (u === 0x0a || u === 0x09) {
      const vk = u === 0x0a ? WIN.VK_RETURN : WIN.VK_TAB
      events.push(keybd(vk, 0, 0), keybd(vk, 0, WIN.KEYEVENTF_KEYUP))
      typed++
      continue
    }
    if (u < 0x20 || (u >= 0x7f && u < 0xa0)) { skipped++; continue }
    events.push(keybd(0, u, WIN.KEYEVENTF_UNICODE), keybd(0, u, WIN.KEYEVENTF_UNICODE | WIN.KEYEVENTF_KEYUP))
    typed++
  }
  return { events, typed, skipped }
}

/** VK taps that bring CapsLock / NumLock to the wanted state. */
export function buildLockToggle(current: LockState, wanted: Partial<LockState>): WinInput[] {
  const out: WinInput[] = []
  const tap = (vk: number): void => { out.push(keybd(vk, 0, 0), keybd(vk, 0, WIN.KEYEVENTF_KEYUP)) }
  if (wanted.capsLock !== undefined && wanted.capsLock !== current.capsLock) tap(WIN.VK_CAPITAL)
  if (wanted.numLock !== undefined && wanted.numLock !== current.numLock) tap(WIN.VK_NUMLOCK)
  return out
}

// ---- backend ----------------------------------------------------------------------------------

/** The three user32 functions the backend needs (injectable for tests). */
export interface User32 {
  SendInput(count: number, events: WinInput[], cbSize: number): number
  GetSystemMetrics(index: number): number
  GetKeyState(vk: number): number
}

export interface Win32BackendOptions {
  keymap?: Keymap
  nativeRequire?: NativeRequire
  /** Test seam: replaces koffi + user32.dll. */
  user32?: User32
  /** With `user32`: the INPUT size to pass. */
  inputSize?: number
  arch?: string
}

export class Win32Backend implements InjectorBackend {
  readonly name = 'koffi-win32'
  private readonly keymap: Keymap
  private readonly user32: User32
  private readonly cb: number
  private readonly pressedKeys = new Map<string, { win: number | null; winExt: boolean }>()
  private readonly pressedButtons = new Set<MouseButtonName>()
  private closed = false

  constructor(opts: Win32BackendOptions = {}) {
    this.keymap = opts.keymap ?? DOM_CODE_MAP
    if (opts.user32) {
      this.user32 = opts.user32
      this.cb = opts.inputSize ?? SIZEOF_INPUT_X64
    } else {
      const koffi = loadKoffi(opts.nativeRequire)
      const types = defineWinTypes(koffi)
      this.cb = koffi.sizeof(types.INPUT)
      const expected = (opts.arch ?? process.arch) === 'ia32' ? 28 : SIZEOF_INPUT_X64
      if (this.cb !== expected) throw new Error(`unexpected sizeof(INPUT) = ${this.cb}`)
      const lib = koffi.load('user32.dll')
      this.user32 = {
        SendInput: lib.func('uint32 __stdcall SendInput(uint32 cInputs, GD_INPUT *pInputs, int cbSize)'),
        GetSystemMetrics: lib.func('int __stdcall GetSystemMetrics(int nIndex)'),
        GetKeyState: lib.func('int16 __stdcall GetKeyState(int nVirtKey)')
      } as User32
    }
    // Self-test: a zero-length relative move must be accepted (SendInput returns the number of events inserted).
    if (this.send([mouse(0, 0, 0, WIN.MOUSEEVENTF_MOVE)]) !== 1) {
      throw new Error('SendInput self-test failed (blocked by UIPI or wrong INPUT layout)')
    }
  }

  private send(events: WinInput[]): number {
    return events.length ? this.user32.SendInput(events.length, events, this.cb) : 0
  }

  private swapped(): boolean {
    return this.user32.GetSystemMetrics(WIN.SM_SWAPBUTTON) !== 0
  }

  virtualScreen(): VirtualScreen {
    const g = (i: number): number => this.user32.GetSystemMetrics(i)
    return { x: g(WIN.SM_XVIRTUALSCREEN), y: g(WIN.SM_YVIRTUALSCREEN), w: g(WIN.SM_CXVIRTUALSCREEN), h: g(WIN.SM_CYVIRTUALSCREEN) }
  }

  moveTo(x: number, y: number): void {
    if (this.closed) return
    this.send([buildMove(x, y, this.virtualScreen())])
  }

  button(button: MouseButtonName, down: boolean): boolean {
    if (this.closed) return false
    const ev = buildButton(button, down, this.swapped())
    if (down) this.pressedButtons.add(button)
    else this.pressedButtons.delete(button)
    return this.send([ev]) === 1
  }

  scroll(dx: number, dy: number): void {
    if (this.closed) return
    this.send(buildScroll(dx, dy))
  }

  /** A repeated "down" is injected again: Windows does not auto-repeat injected keys, the viewer's repeats drive it. */
  key(code: string, down: boolean): boolean {
    if (this.closed) return false
    const entry = Object.hasOwn(this.keymap, code) ? this.keymap[code] : undefined
    const ev = buildKey(entry, down)
    if (!ev || !entry) return false
    if (down) this.pressedKeys.set(code, entry)
    else this.pressedKeys.delete(code)
    return this.send([ev]) === 1
  }

  async typeText(text: string): Promise<TypeTextResult> {
    if (this.closed) return { typed: 0, skipped: 0 }
    this.releaseKeys()
    const { events, typed, skipped } = buildText(String(text))
    for (let i = 0; i < events.length; i += TEXT_BATCH) this.send(events.slice(i, i + TEXT_BATCH))
    return { typed, skipped }
  }

  lockState(): LockState {
    return {
      capsLock: (this.user32.GetKeyState(WIN.VK_CAPITAL) & 1) !== 0,
      numLock: (this.user32.GetKeyState(WIN.VK_NUMLOCK) & 1) !== 0
    }
  }

  setLockState(state: Partial<LockState> = {}): void {
    this.send(buildLockToggle(this.lockState(), state))
  }

  private releaseKeys(): void {
    const events: WinInput[] = []
    for (const entry of this.pressedKeys.values()) {
      const ev = buildKey(entry, false)
      if (ev) events.push(ev)
    }
    this.pressedKeys.clear()
    this.send(events)
  }

  releaseAll(): void {
    if (this.closed) return
    const swapped = this.swapped()
    const events = [...this.pressedButtons].map((b) => buildButton(b, false, swapped))
    this.pressedButtons.clear()
    this.send(events)
    this.releaseKeys()
  }

  close(): void {
    if (this.closed) return
    this.releaseAll()
    this.closed = true
  }
}
