/**
 * DOM `KeyboardEvent.code` -> native key identifiers, for the host-side input injector.
 *
 * The table itself (`dom-code-map.ts`) is generated data: the Chromium 156 DOM code table read in
 * reverse (see its header for the source). This file is the typed accessor; it is isomorphic so the
 * viewer can also use it to decide whether a code is forwardable at all.
 */
import { DOM_CODE_MAP, type DomCode, type NativeKey } from './dom-code-map'

export { DOM_CODE_MAP }
export type { DomCode, NativeKey }

const TABLE: Readonly<Record<string, NativeKey>> = DOM_CODE_MAP

/** Every known `KeyboardEvent.code` value. */
export const DOM_CODES = Object.freeze(Object.keys(DOM_CODE_MAP)) as readonly DomCode[]

export function isDomCode(code: unknown): code is DomCode {
  return typeof code === 'string' && Object.hasOwn(DOM_CODE_MAP, code)
}

/** Native identifiers of a DOM code, or `undefined` for an unknown code (never throws, no prototype lookups). */
export function nativeKey(code: string): NativeKey | undefined {
  return Object.hasOwn(TABLE, code) ? TABLE[code] : undefined
}

/** X11 keycode usable with XTestFakeKeyEvent (8..255), or null when the key cannot be injected through XTest. */
export function x11Keycode(code: string): number | null {
  const x11 = nativeKey(code)?.x11
  return typeof x11 === 'number' && x11 >= 8 && x11 <= 255 ? x11 : null
}

/** Windows set-1 scancode + extended flag for SendInput(KEYEVENTF_SCANCODE), or null. */
export function winScancode(code: string): { scancode: number; extended: boolean } | null {
  const key = nativeKey(code)
  return key && typeof key.win === 'number' ? { scancode: key.win, extended: key.winExt } : null
}

/** macOS virtual keycode (kVK_*) for CGEventCreateKeyboardEvent, or null. */
export function macKeycode(code: string): number | null {
  const mac = nativeKey(code)?.mac
  return typeof mac === 'number' ? mac : null
}

const MODIFIER_CODES: ReadonlySet<string> = new Set([
  'ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight'
])

export function isModifierCode(code: string): boolean {
  return MODIFIER_CODES.has(code)
}
