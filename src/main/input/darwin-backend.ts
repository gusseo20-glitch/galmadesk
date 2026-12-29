/**
 * macOS input backend: koffi -> CoreGraphics (Quartz Event Services).
 *
 * !!! NEVER EXECUTED ON macOS. Nothing in the class below could be run in the Linux build environment;
 * !!! only its pure helpers are unit-tested (darwin-backend.test.ts, which also drives the class
 * !!! against a recording fake of the CoreGraphics functions).
 *
 * Sources checked for this file:
 *   - function signatures: CGEvent.h (CGEventCreateMouseEvent, CGEventCreateKeyboardEvent,
 *     CGEventCreateScrollWheelEvent2 [non-variadic, macOS 10.13+], CGEventSetFlags,
 *     CGEventSetIntegerValueField, CGEventKeyboardSetUnicodeString, CGEventPost);
 *   - constants: CGEventTypes.h (kCGMouseButton*, kCGScrollEventUnitPixel = 0, kCGMouseEventClickState = 1,
 *     kCGKeyboardEventAutorepeat = 8, kCGHIDEventTap = 0 / kCGSessionEventTap = 1, kCGEvent* = NX_*) and
 *     IOLLEvent.h for the NX_* values (event types 1-7, 25-27; modifier masks 0x10000..0x100000);
 *   - virtual keycodes: the DOM code table (src/shared/keymap, generated from Chromium's table);
 *   - semantics: keys by virtual keycode with explicit modifier flags, text through
 *     CGEventKeyboardSetUnicodeString on a Space key event, "dragged" events while a button is held,
 *     click-count field for double clicks (the same things @jitsi/robotjs does in src/mouse.c, src/keypress.c).
 *
 * Requires the Accessibility permission (systemPreferences.isTrustedAccessibilityClient): without it
 * CGEventPost is silently ignored. Coordinates are global display points = Electron DIP on macOS.
 */
import { DOM_CODE_MAP } from '@shared/keymap'
import { loadKoffi, type NativeRequire } from './native'
import { WHEEL_DELTA, type InjectorBackend, type Keymap, type MouseButtonName, type TypeTextResult } from './types'

export const CG = Object.freeze({
  kCGHIDEventTap: 0,
  kCGSessionEventTap: 1,
  kCGEventLeftMouseDown: 1,
  kCGEventLeftMouseUp: 2,
  kCGEventRightMouseDown: 3,
  kCGEventRightMouseUp: 4,
  kCGEventMouseMoved: 5,
  kCGEventLeftMouseDragged: 6,
  kCGEventRightMouseDragged: 7,
  kCGEventOtherMouseDown: 25,
  kCGEventOtherMouseUp: 26,
  kCGEventOtherMouseDragged: 27,
  kCGMouseButtonLeft: 0,
  kCGMouseButtonRight: 1,
  kCGMouseButtonCenter: 2,
  kCGMouseEventClickState: 1,
  kCGKeyboardEventAutorepeat: 8,
  kCGScrollEventUnitPixel: 0,
  kCGEventFlagMaskAlphaShift: 0x10000,
  kCGEventFlagMaskShift: 0x20000,
  kCGEventFlagMaskControl: 0x40000,
  kCGEventFlagMaskAlternate: 0x80000,
  kCGEventFlagMaskCommand: 0x100000,
  kVK_Return: 0x24,
  kVK_Tab: 0x30,
  kVK_Space: 0x31,
  kVK_CapsLock: 0x39
})

/** CGMouseButton numbers; 3 and 4 are the conventional back / forward "other" buttons. */
export const CG_BUTTON_NUMBER: Readonly<Record<MouseButtonName, number>> = { left: 0, right: 1, middle: 2, back: 3, forward: 4 }

const MODIFIER_FLAG: Readonly<Record<string, number>> = {
  ShiftLeft: CG.kCGEventFlagMaskShift,
  ShiftRight: CG.kCGEventFlagMaskShift,
  ControlLeft: CG.kCGEventFlagMaskControl,
  ControlRight: CG.kCGEventFlagMaskControl,
  AltLeft: CG.kCGEventFlagMaskAlternate,
  AltRight: CG.kCGEventFlagMaskAlternate,
  MetaLeft: CG.kCGEventFlagMaskCommand,
  MetaRight: CG.kCGEventFlagMaskCommand
}

/** One notch (120) = 40 px of pixel scrolling; product decision. */
export const MAC_PIXELS_PER_NOTCH = 40
export const DOUBLE_CLICK_MS = 500
export const DOUBLE_CLICK_SLOP = 4
/** CGEventKeyboardSetUnicodeString accepts at most 20 UTF-16 units per event. */
export const MAX_UNICODE_UNITS = 20

// ---- pure helpers -----------------------------------------------------------------------------

export type MousePhase = 'down' | 'up' | 'drag'

export function mouseEventType(button: MouseButtonName, phase: MousePhase): number {
  if (button === 'left') {
    return phase === 'down' ? CG.kCGEventLeftMouseDown : phase === 'up' ? CG.kCGEventLeftMouseUp : CG.kCGEventLeftMouseDragged
  }
  if (button === 'right') {
    return phase === 'down' ? CG.kCGEventRightMouseDown : phase === 'up' ? CG.kCGEventRightMouseUp : CG.kCGEventRightMouseDragged
  }
  return phase === 'down' ? CG.kCGEventOtherMouseDown : phase === 'up' ? CG.kCGEventOtherMouseUp : CG.kCGEventOtherMouseDragged
}

export interface ClickRecord {
  button: MouseButtonName
  x: number
  y: number
  t: number
  count: number
}

/** Click-count bookkeeping: AppKit only recognises a double click if the events carry click state 2. */
export function nextClickCount(last: ClickRecord | null, button: MouseButtonName, x: number, y: number, now: number): ClickRecord {
  const same =
    last !== null &&
    last.button === button &&
    now - last.t <= DOUBLE_CLICK_MS &&
    Math.abs(x - last.x) <= DOUBLE_CLICK_SLOP &&
    Math.abs(y - last.y) <= DOUBLE_CLICK_SLOP
  return { button, x, y, t: now, count: same && last ? last.count + 1 : 1 }
}

/** dx,dy in WHEEL_DELTA units (+dy = down, +dx = right) -> CG pixel wheels (+wheel1 = up, +wheel2 = left). */
export function scrollPixels(dx: number, dy: number): { wheel1: number; wheel2: number } {
  const px = (v: number): number => {
    const r = -Math.round((v * MAC_PIXELS_PER_NOTCH) / WHEEL_DELTA)
    return r === 0 ? 0 : r // no negative zero
  }
  return { wheel1: px(dy), wheel2: px(dx) }
}

export type TextPiece = { kind: 'key'; keycode: number } | { kind: 'text'; units: number[] }

/** Splits text into injectable pieces on grapheme boundaries: Return / Tab key taps and Unicode strings
 *  of at most 20 UTF-16 units. Control characters and over-long graphemes are skipped. */
export function textPieces(text: string): { pieces: TextPiece[]; skipped: number } {
  const pieces: TextPiece[] = []
  let skipped = 0
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  for (const { segment } of segmenter.segment(text.replace(/\r\n?/g, '\n'))) {
    if (segment === '\n') { pieces.push({ kind: 'key', keycode: CG.kVK_Return }); continue }
    if (segment === '\t') { pieces.push({ kind: 'key', keycode: CG.kVK_Tab }); continue }
    const cp = segment.codePointAt(0) ?? 0
    if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0) || segment.length > MAX_UNICODE_UNITS) { skipped++; continue }
    pieces.push({ kind: 'text', units: Array.from({ length: segment.length }, (_, i) => segment.charCodeAt(i)) })
  }
  return { pieces, skipped }
}

/** Modifier flags after `code` went down/up, given the other codes still held. */
export function modifierFlagsAfter(flags: number, code: string, down: boolean, held: Iterable<string>): number {
  const flag = MODIFIER_FLAG[code]
  if (flag === undefined) return flags
  if (down) return flags | flag
  for (const other of held) if (other !== code && MODIFIER_FLAG[other] === flag) return flags
  return flags & ~flag
}

// ---- backend ----------------------------------------------------------------------------------

type EventRef = unknown

/** The CoreGraphics / CoreFoundation functions the backend needs (injectable for tests). */
export interface CoreGraphics {
  createMouseEvent(source: null, type: number, pos: { x: number; y: number }, button: number): EventRef
  createKeyboardEvent(source: null, keycode: number, down: boolean): EventRef
  createScrollEvent(source: null, units: number, wheelCount: number, wheel1: number, wheel2: number, wheel3: number): EventRef
  setFlags(event: EventRef, flags: number): void
  setIntegerField(event: EventRef, field: number, value: number): void
  setUnicodeString(event: EventRef, length: number, units: number[]): void
  post(tap: number, event: EventRef): void
  release(event: EventRef): void
}

let cachedCoreGraphics: CoreGraphics | null = null
function bindCoreGraphics(nativeRequire?: NativeRequire): CoreGraphics {
  if (cachedCoreGraphics) return cachedCoreGraphics
  const koffi = loadKoffi(nativeRequire)
  koffi.struct('GD_CGPoint', { x: 'double', y: 'double' })
  const cg = koffi.load('/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices')
  const cf = koffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation')
  cachedCoreGraphics = {
    createMouseEvent: cg.func('void *CGEventCreateMouseEvent(void *source, uint32 type, GD_CGPoint pos, uint32 button)'),
    createKeyboardEvent: cg.func('void *CGEventCreateKeyboardEvent(void *source, uint16 virtualKey, bool keyDown)'),
    createScrollEvent: cg.func(
      'void *CGEventCreateScrollWheelEvent2(void *source, uint32 units, uint32 wheelCount, int32 wheel1, int32 wheel2, int32 wheel3)'
    ),
    setFlags: cg.func('void CGEventSetFlags(void *event, uint64 flags)'),
    setIntegerField: cg.func('void CGEventSetIntegerValueField(void *event, uint32 field, int64 value)'),
    setUnicodeString: cg.func('void CGEventKeyboardSetUnicodeString(void *event, unsigned long length, const uint16 *str)'),
    post: cg.func('void CGEventPost(uint32 tap, void *event)'),
    release: cf.func('void CFRelease(void *cf)')
  } as CoreGraphics
  return cachedCoreGraphics
}

export interface DarwinBackendOptions {
  keymap?: Keymap
  nativeRequire?: NativeRequire
  /** Test seam: replaces koffi + the system frameworks. */
  coreGraphics?: CoreGraphics
  now?: () => number
}

export class DarwinBackend implements InjectorBackend {
  readonly name = 'koffi-darwin'
  private readonly keymap: Keymap
  private readonly f: CoreGraphics
  private readonly now: () => number
  private pos = { x: 0, y: 0 }
  private readonly buttons = new Set<MouseButtonName>()
  /** modifier flags currently held through key() */
  private flags = 0
  private capsLock = false
  private readonly pressedKeys = new Map<string, number>()
  private lastClick: ClickRecord | null = null
  private closed = false

  constructor(opts: DarwinBackendOptions = {}) {
    this.keymap = opts.keymap ?? DOM_CODE_MAP
    this.f = opts.coreGraphics ?? bindCoreGraphics(opts.nativeRequire)
    this.now = opts.now ?? Date.now
  }

  private post(event: EventRef): void {
    if (!event) throw new Error('CGEventCreate* returned NULL')
    this.f.post(CG.kCGSessionEventTap, event)
    this.f.release(event)
  }

  moveTo(x: number, y: number): void {
    if (this.closed) return
    this.pos = { x, y }
    // Apps only see a drag when "dragged" events are sent while a button is held.
    const held = this.buttons.values().next().value
    const type = held ? mouseEventType(held, 'drag') : CG.kCGEventMouseMoved
    const event = this.f.createMouseEvent(null, type, this.pos, held ? CG_BUTTON_NUMBER[held] : 0)
    if (!event) throw new Error('CGEventCreateMouseEvent returned NULL')
    this.f.setFlags(event, this.flags)
    this.post(event)
  }

  button(button: MouseButtonName, down: boolean): boolean {
    if (!Object.hasOwn(CG_BUTTON_NUMBER, button)) throw new RangeError(`unknown mouse button: ${String(button)}`)
    if (this.closed) return false
    if (down) {
      this.buttons.add(button)
      this.lastClick = nextClickCount(this.lastClick, button, this.pos.x, this.pos.y, this.now())
    } else {
      this.buttons.delete(button)
    }
    const event = this.f.createMouseEvent(null, mouseEventType(button, down ? 'down' : 'up'), this.pos, CG_BUTTON_NUMBER[button])
    if (!event) throw new Error('CGEventCreateMouseEvent returned NULL')
    const clicks = this.lastClick && this.lastClick.button === button ? this.lastClick.count : 1
    this.f.setIntegerField(event, CG.kCGMouseEventClickState, clicks)
    this.f.setFlags(event, this.flags)
    this.post(event)
    return true
  }

  scroll(dx: number, dy: number): void {
    if (this.closed) return
    const { wheel1, wheel2 } = scrollPixels(dx, dy)
    if (wheel1 || wheel2) this.post(this.f.createScrollEvent(null, CG.kCGScrollEventUnitPixel, 2, wheel1, wheel2, 0))
  }

  key(code: string, down: boolean): boolean {
    if (this.closed) return false
    const entry = Object.hasOwn(this.keymap, code) ? this.keymap[code] : undefined
    if (!entry || entry.mac === null) return false
    const repeat = down && this.pressedKeys.has(code)
    if (down) this.pressedKeys.set(code, entry.mac)
    else this.pressedKeys.delete(code)
    // Posted events do not pick up the state of previously posted modifier keys: carry the flags ourselves.
    this.flags = modifierFlagsAfter(this.flags, code, down, this.pressedKeys.keys())
    if (entry.mac === CG.kVK_CapsLock && down && !repeat) this.capsLock = !this.capsLock
    const event = this.f.createKeyboardEvent(null, entry.mac, down)
    if (!event) throw new Error('CGEventCreateKeyboardEvent returned NULL')
    this.f.setFlags(event, this.flags | (this.capsLock ? CG.kCGEventFlagMaskAlphaShift : 0))
    if (repeat) this.f.setIntegerField(event, CG.kCGKeyboardEventAutorepeat, 1) // macOS does not auto-repeat posted keys
    this.post(event)
    return true
  }

  async typeText(text: string): Promise<TypeTextResult> {
    if (this.closed) return { typed: 0, skipped: 0 }
    this.releaseKeys()
    const { pieces, skipped } = textPieces(String(text))
    let typed = 0
    for (const piece of pieces) {
      const keycode = piece.kind === 'key' ? piece.keycode : CG.kVK_Space
      for (const down of [true, false]) {
        const event = this.f.createKeyboardEvent(null, keycode, down)
        if (!event) throw new Error('CGEventCreateKeyboardEvent returned NULL')
        this.f.setFlags(event, 0)
        if (piece.kind === 'text') this.f.setUnicodeString(event, piece.units.length, piece.units)
        this.post(event)
      }
      typed++
    }
    return { typed, skipped }
  }

  private releaseKeys(): void {
    for (const code of [...this.pressedKeys.keys()]) this.key(code, false)
    this.flags = 0
  }

  releaseAll(): void {
    if (this.closed) return
    for (const b of [...this.buttons]) this.button(b, false)
    this.releaseKeys()
  }

  close(): void {
    if (this.closed) return
    this.releaseAll()
    this.closed = true
  }
}
