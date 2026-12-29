/**
 * Linux/X11 input backend: koffi (FFI) -> libX11 + libXtst (XTest) + XKB.
 *
 * Keys are injected by keycode (the physical key; the host layout decides the character) and text is
 * injected by temporarily binding Unicode keysyms to keycodes no keyboard uses ("scratch" keycodes).
 * Everything is synchronous and non-blocking except typeText(), which must wait REMAP_SETTLE_MS after a
 * keymap change and never re-binds a scratch keycode within REMAP_GUARD_MS of its last use.
 *
 * Validated against a real observer window under Xvfb + openbox: `tools/harness/input/run.mjs`.
 */
import { DOM_CODE_MAP } from '@shared/keymap'
import { loadKoffi, type KoffiModule, type NativeRequire } from './native'
import { WHEEL_DELTA, type InjectorBackend, type Keymap, type LockState, type MouseButtonName, type TypeTextResult } from './types'

const XkbUseCoreKbd = 0x0100
const LockMask = 2
const XK_Num_Lock = 0xff7f
/** A scratch keycode is not re-bound until this long after its last use. */
export const REMAP_GUARD_MS = 200
/** Wait after XChangeKeyboardMapping before pressing the key: clients need a moment to pick up the new
 *  map (measured in the spike: wrong characters at 0-2 ms, none at >= 5 ms). */
export const REMAP_SETTLE_MS = 25
const MAX_NOTCHES_PER_CALL = 50
const X_BUTTON: Readonly<Record<MouseButtonName, number>> = { left: 1, middle: 2, right: 3, back: 8, forward: 9 }
/** evdev keycodes + 8 */
const KC_RETURN = 36
const KC_TAB = 23
/** Keys of the DOM code table that produce text on some layout (candidates for direct typing). */
const TEXT_KEY_CODE =
  /^(Key[A-Z]|Digit\d|Minus|Equal|BracketLeft|BracketRight|Backslash|Semicolon|Quote|Backquote|Comma|Period|Slash|Space|IntlBackslash|IntlRo|IntlYen)$/

type Ptr = unknown
type Out<T> = [T]

interface XkbState {
  group: number
  locked_mods: number
  mods: number
}

interface X11Functions {
  XOpenDisplay(name: string | null): Ptr
  XCloseDisplay(dpy: Ptr): number
  XFlush(dpy: Ptr): number
  XSync(dpy: Ptr, discard: number): number
  XDefaultRootWindow(dpy: Ptr): number | bigint
  XDefaultScreen(dpy: Ptr): number
  XDisplayWidth(dpy: Ptr, screen: number): number
  XDisplayHeight(dpy: Ptr, screen: number): number
  XDisplayKeycodes(dpy: Ptr, min: Out<number>, max: Out<number>): number
  XGetKeyboardMapping(dpy: Ptr, first: number, count: number, per: Out<number>): Ptr
  XChangeKeyboardMapping(dpy: Ptr, first: number, per: number, keysyms: number[], count: number): number
  XFree(data: Ptr): number
  XQueryPointer(
    dpy: Ptr, w: number | bigint, root: Out<number>, child: Out<number>,
    rx: Out<number>, ry: Out<number>, wx: Out<number>, wy: Out<number>, mask: Out<number>
  ): number
  XQueryKeymap(dpy: Ptr, keys: Uint8Array): number
  XkbGetState(dpy: Ptr, device: number, state: Partial<XkbState>): number
  XkbLockModifiers(dpy: Ptr, device: number, affect: number, values: number): number
  XkbKeysymToModifiers(dpy: Ptr, keysym: number): number
  XTestQueryExtension(dpy: Ptr, ev: Out<number>, err: Out<number>, major: Out<number>, minor: Out<number>): number
  XTestGrabControl(dpy: Ptr, impervious: number): number
  XTestFakeKeyEvent(dpy: Ptr, keycode: number, press: number, delay: number): number
  XTestFakeButtonEvent(dpy: Ptr, button: number, press: number, delay: number): number
  XTestFakeMotionEvent(dpy: Ptr, screen: number, x: number, y: number, delay: number): number
}

interface Bound {
  koffi: KoffiModule
  fn: X11Functions
}

// koffi type names are process-global: bind once.
let bound: Bound | null = null
function bind(nativeRequire?: NativeRequire): Bound {
  if (bound) return bound
  const koffi = loadKoffi(nativeRequire)
  const x11 = koffi.load('libX11.so.6')
  const xtst = koffi.load('libXtst.so.6')
  koffi.struct('GD_XkbStateRec', {
    group: 'uint8', locked_group: 'uint8', base_group: 'uint16', latched_group: 'uint16',
    mods: 'uint8', base_mods: 'uint8', latched_mods: 'uint8', locked_mods: 'uint8',
    compat_state: 'uint8', grab_mods: 'uint8', compat_grab_mods: 'uint8', lookup_mods: 'uint8',
    compat_lookup_mods: 'uint8', ptr_buttons: 'uint16'
  })
  const fn = {
    XOpenDisplay: x11.func('void *XOpenDisplay(const char *name)'),
    XCloseDisplay: x11.func('int XCloseDisplay(void *dpy)'),
    XFlush: x11.func('int XFlush(void *dpy)'),
    XSync: x11.func('int XSync(void *dpy, int discard)'),
    XDefaultRootWindow: x11.func('unsigned long XDefaultRootWindow(void *dpy)'),
    XDefaultScreen: x11.func('int XDefaultScreen(void *dpy)'),
    XDisplayWidth: x11.func('int XDisplayWidth(void *dpy, int screen)'),
    XDisplayHeight: x11.func('int XDisplayHeight(void *dpy, int screen)'),
    XDisplayKeycodes: x11.func('int XDisplayKeycodes(void *dpy, _Out_ int *min, _Out_ int *max)'),
    XGetKeyboardMapping: x11.func('void *XGetKeyboardMapping(void *dpy, uint8 first, int count, _Out_ int *per)'),
    XChangeKeyboardMapping: x11.func('int XChangeKeyboardMapping(void *dpy, int first, int per, unsigned long *keysyms, int count)'),
    XFree: x11.func('int XFree(void *data)'),
    XQueryPointer: x11.func(
      'int XQueryPointer(void *dpy, unsigned long w, _Out_ unsigned long *root, _Out_ unsigned long *child, ' +
        '_Out_ int *rx, _Out_ int *ry, _Out_ int *wx, _Out_ int *wy, _Out_ unsigned int *mask)'
    ),
    XQueryKeymap: x11.func('int XQueryKeymap(void *dpy, _Out_ uint8 *keys)'),
    XkbGetState: x11.func('int XkbGetState(void *dpy, unsigned int device, _Out_ GD_XkbStateRec *state)'),
    XkbLockModifiers: x11.func('int XkbLockModifiers(void *dpy, unsigned int device, unsigned int affect, unsigned int values)'),
    XkbKeysymToModifiers: x11.func('unsigned int XkbKeysymToModifiers(void *dpy, unsigned long keysym)'),
    XTestQueryExtension: xtst.func('int XTestQueryExtension(void *dpy, _Out_ int *ev, _Out_ int *err, _Out_ int *major, _Out_ int *minor)'),
    XTestGrabControl: xtst.func('int XTestGrabControl(void *dpy, int impervious)'),
    XTestFakeKeyEvent: xtst.func('int XTestFakeKeyEvent(void *dpy, unsigned int keycode, int press, unsigned long delay)'),
    XTestFakeButtonEvent: xtst.func('int XTestFakeButtonEvent(void *dpy, unsigned int button, int press, unsigned long delay)'),
    XTestFakeMotionEvent: xtst.func('int XTestFakeMotionEvent(void *dpy, int screen, int x, int y, unsigned long delay)')
  } as unknown as X11Functions
  bound = { koffi, fn }
  return bound
}

/** Unicode code point -> X keysym (the rule Xlib applies to "U+XXXX" names). 0 = cannot be typed. */
export function keysymForCodePoint(cp: number): number {
  if (cp > 0x10ffff || cp < 0x20 || (cp > 0x7e && cp < 0xa0)) return 0
  if (cp >= 0xd800 && cp <= 0xdfff) return 0 // lone surrogate
  return cp < 0x100 ? cp : cp | 0x01000000
}

/** Keysyms that stand for text: Latin-1 printable and the Unicode keysym range. */
function isTextKeysym(ks: number): boolean {
  return (ks >= 0x20 && ks <= 0x7e) || (ks >= 0xa0 && ks <= 0xff) || (ks >= 0x01000100 && ks <= 0x0110ffff)
}

interface ScratchSlot {
  kc: number
  keysym: number
  lastUse: number
}
interface DirectKey {
  kc: number
  shift: boolean
}
type TextItem = DirectKey | { sym: number }

export interface X11BackendOptions {
  /** X display name; default $DISPLAY. */
  display?: string
  keymap?: Keymap
  nativeRequire?: NativeRequire
}

export class X11Backend implements InjectorBackend {
  readonly name = 'koffi-x11'
  readonly xtestVersion: string
  /** Number of scratch-keycode bindings made so far (diagnostics). */
  remaps = 0

  private readonly L: X11Functions
  private readonly koffi: KoffiModule
  private readonly keymap: Keymap
  private dpy: Ptr
  private readonly root: number | bigint
  private readonly minKeycode: number
  private readonly maxKeycode: number
  private readonly numLockMask: number
  private readonly pressedKeys = new Set<number>()
  private readonly pressedButtons = new Set<number>()
  private readonly scrollAcc = { x: 0, y: 0 }
  private scratch: { pool: ScratchSlot[]; bySym: Map<number, ScratchSlot> } | null = null
  private reserved: Set<number> | null = null
  private realKeys: number[] = []
  private shiftKeycode: number | null = null
  private closed = false

  constructor(opts: X11BackendOptions = {}) {
    const { koffi, fn: L } = bind(opts.nativeRequire)
    this.L = L
    this.koffi = koffi
    this.keymap = opts.keymap ?? DOM_CODE_MAP
    this.dpy = L.XOpenDisplay(opts.display ?? null) // null => $DISPLAY
    if (!this.dpy) throw new Error(`XOpenDisplay failed (DISPLAY=${opts.display ?? process.env['DISPLAY'] ?? ''})`)
    const ev: Out<number> = [0], err: Out<number> = [0], major: Out<number> = [0], minor: Out<number> = [0]
    if (!L.XTestQueryExtension(this.dpy, ev, err, major, minor)) {
      L.XCloseDisplay(this.dpy)
      throw new Error('X server has no XTEST extension')
    }
    this.xtestVersion = `${major[0]}.${minor[0]}`
    L.XTestGrabControl(this.dpy, 1) // keep working while another client holds a server grab
    this.root = L.XDefaultRootWindow(this.dpy)
    const lo: Out<number> = [0], hi: Out<number> = [0]
    L.XDisplayKeycodes(this.dpy, lo, hi)
    this.minKeycode = lo[0]
    this.maxKeycode = hi[0]
    this.numLockMask = L.XkbKeysymToModifiers(this.dpy, XK_Num_Lock) || 0x10
  }

  // ---- pointer -------------------------------------------------------------------------------

  /** Absolute move in root-window pixels (all monitors share one X screen). */
  moveTo(x: number, y: number): void {
    if (this.closed) return
    this.L.XTestFakeMotionEvent(this.dpy, -1, Math.round(x), Math.round(y), 0)
    this.L.XFlush(this.dpy)
  }

  button(button: MouseButtonName, down: boolean): boolean {
    const n = X_BUTTON[button]
    if (!n) throw new RangeError(`unknown mouse button: ${String(button)}`)
    if (this.closed) return false
    if (down) this.pressedButtons.add(n)
    else this.pressedButtons.delete(n)
    this.L.XTestFakeButtonEvent(this.dpy, n, down ? 1 : 0, 0)
    this.L.XFlush(this.dpy)
    return true
  }

  /** X11 core/XTest only has whole notches (buttons 4-7), so fractions are accumulated. */
  scroll(dx: number, dy: number): { notchesX: number; notchesY: number } {
    if (this.closed) return { notchesX: 0, notchesY: 0 }
    const acc = this.scrollAcc
    if (dx && Math.sign(dx) !== Math.sign(acc.x)) acc.x = 0 // direction change: drop the remainder
    if (dy && Math.sign(dy) !== Math.sign(acc.y)) acc.y = 0
    acc.x += dx
    acc.y += dy
    const nx = Math.trunc(acc.x / WHEEL_DELTA)
    const ny = Math.trunc(acc.y / WHEEL_DELTA)
    acc.x -= nx * WHEEL_DELTA
    acc.y -= ny * WHEEL_DELTA
    const click = (button: number, n: number): void => {
      for (let i = 0; i < n; i++) {
        this.L.XTestFakeButtonEvent(this.dpy, button, 1, 0)
        this.L.XTestFakeButtonEvent(this.dpy, button, 0, 0)
      }
    }
    if (ny) click(ny > 0 ? 5 : 4, Math.min(Math.abs(ny), MAX_NOTCHES_PER_CALL))
    if (nx) click(nx > 0 ? 7 : 6, Math.min(Math.abs(nx), MAX_NOTCHES_PER_CALL))
    if (nx || ny) this.L.XFlush(this.dpy)
    return { notchesX: nx, notchesY: ny }
  }

  /** Pointer position and button/modifier mask as the X server sees them (diagnostics / tests). */
  pointer(): { x: number; y: number; mask: number } {
    const r: Out<number> = [0], c: Out<number> = [0], rx: Out<number> = [0], ry: Out<number> = [0]
    const wx: Out<number> = [0], wy: Out<number> = [0], m: Out<number> = [0]
    this.L.XQueryPointer(this.dpy, this.root, r, c, rx, ry, wx, wy, m)
    return { x: rx[0], y: ry[0], mask: m[0] }
  }

  screenSize(): { width: number; height: number } {
    const s = this.L.XDefaultScreen(this.dpy)
    return { width: this.L.XDisplayWidth(this.dpy, s), height: this.L.XDisplayHeight(this.dpy, s) }
  }

  // ---- keyboard ------------------------------------------------------------------------------

  /** X keycode for a DOM code, or null when it cannot be injected on this server. */
  keycodeFor(code: string): number | null {
    const entry = Object.hasOwn(this.keymap, code) ? this.keymap[code] : undefined
    const kc = entry ? entry.x11 : null
    return kc !== null && kc >= this.minKeycode && kc <= this.maxKeycode ? kc : null
  }

  /** A repeated "down" for a key that is already down is ignored: the X server auto-repeats by itself. */
  key(code: string, down: boolean): boolean {
    if (this.closed) return false
    const kc = this.keycodeFor(code)
    if (kc === null) return false
    if (down) {
      if (this.pressedKeys.has(kc)) return true
      this.pressedKeys.add(kc)
    } else {
      this.pressedKeys.delete(kc)
    }
    this.L.XTestFakeKeyEvent(this.dpy, kc, down ? 1 : 0, 0)
    this.L.XFlush(this.dpy)
    return true
  }

  private xkbState(): XkbState {
    const st: Partial<XkbState> = {}
    this.L.XkbGetState(this.dpy, XkbUseCoreKbd, st)
    return { group: st.group ?? 0, locked_mods: st.locked_mods ?? 0, mods: st.mods ?? 0 }
  }

  lockState(): LockState & { mods: number; group: number } {
    const st = this.xkbState()
    return {
      capsLock: (st.locked_mods & LockMask) !== 0,
      numLock: (st.locked_mods & this.numLockMask) !== 0,
      mods: st.mods,
      group: st.group
    }
  }

  /** Force CapsLock / NumLock without sending the key. */
  setLockState(state: Partial<LockState> = {}): void {
    let affect = 0
    let values = 0
    if (state.capsLock !== undefined) {
      affect |= LockMask
      if (state.capsLock) values |= LockMask
    }
    if (state.numLock !== undefined) {
      affect |= this.numLockMask
      if (state.numLock) values |= this.numLockMask
    }
    if (affect) {
      this.L.XkbLockModifiers(this.dpy, XkbUseCoreKbd, affect, values)
      this.L.XFlush(this.dpy)
    }
  }

  // ---- text ----------------------------------------------------------------------------------
  // 1. characters that the current layout produces on a real key at level 1/2 are typed with that key
  //    (+Shift): no keymap change, natural key events;
  // 2. everything else goes through scratch keycodes temporarily bound to the Unicode keysym. Bindings are
  //    cached (LRU), bound in batches, pressed REMAP_SETTLE_MS after the bind, and a keycode is not
  //    re-bound until REMAP_GUARD_MS after its last use.

  private readKeyboardMapping(): { per: number; sym: (kc: number, col: number) => number } {
    const per: Out<number> = [0]
    const count = this.maxKeycode - this.minKeycode + 1
    const ptr = this.L.XGetKeyboardMapping(this.dpy, this.minKeycode, count, per)
    if (!ptr) throw new Error('XGetKeyboardMapping failed')
    const raw = this.koffi.decode(ptr, 'unsigned long', count * per[0]) as ArrayLike<number | bigint>
    this.L.XFree(ptr)
    const n = per[0]
    const min = this.minKeycode
    return { per: n, sym: (kc, col) => (col < n ? Number(raw[(kc - min) * n + col]) : 0) }
  }

  /** Refresh the scratch pool and the keysym -> real key index from the server's current keymap. */
  private snapshotLayout(group: number): Map<number, DirectKey> {
    const map = this.readKeyboardMapping()
    if (!this.reserved) {
      this.reserved = new Set()
      this.realKeys = []
      for (const [code, entry] of Object.entries(this.keymap)) {
        if (entry.x11 === null || entry.x11 > this.maxKeycode || entry.x11 < this.minKeycode) continue
        this.reserved.add(entry.x11)
        if (TEXT_KEY_CODE.test(code)) this.realKeys.push(entry.x11)
      }
    }
    if (!this.scratch) {
      const pool: ScratchSlot[] = []
      const bySym = new Map<number, ScratchSlot>()
      for (let kc = this.maxKeycode; kc >= this.minKeycode; kc--) {
        // never borrow a keycode that belongs to a real DOM code, even if this layout leaves it empty
        if (this.reserved.has(kc)) continue
        const s0 = map.sym(kc, 0)
        let used = false
        let ours = s0 !== 0 && isTextKeysym(s0) && map.sym(kc, 1) === s0
        for (let c = 0; c < map.per; c++) {
          const v = map.sym(kc, c)
          if (v !== 0) used = true
          if (v !== 0 && v !== s0) ours = false
        }
        if (!used) pool.push({ kc, keysym: 0, lastUse: 0 })
        // A text keysym repeated on every level of a key that no keyboard has is a binding left behind by
        // an earlier instance that died before close(): take it over instead of losing the keycode.
        else if (ours && !bySym.has(s0)) {
          const slot = { kc, keysym: s0, lastUse: 0 }
          pool.push(slot)
          bySym.set(s0, slot)
        }
      }
      pool.sort((a, b) => (a.keysym ? 1 : 0) - (b.keysym ? 1 : 0)) // unbound first, then LRU order
      this.scratch = { pool, bySym }
    } else {
      const s = this.scratch
      for (const slot of [...s.pool]) {
        const now0 = map.sym(slot.kc, 0)
        if (now0 === slot.keysym) continue
        if (slot.keysym) s.bySym.delete(slot.keysym) // somebody (setxkbmap, another tool) replaced the keymap
        slot.keysym = 0
        if (now0 !== 0) s.pool.splice(s.pool.indexOf(slot), 1) // the keycode is in real use now
      }
    }
    // real keys of the active layout (group 1 only; with another group active everything goes via scratch)
    const direct = new Map<number, DirectKey>()
    if (group === 0) {
      for (const kc of this.realKeys) {
        const s0 = map.sym(kc, 0)
        const s1 = map.sym(kc, 1)
        if (isTextKeysym(s0) && !direct.has(s0)) direct.set(s0, { kc, shift: false })
        if (isTextKeysym(s1) && s1 !== s0 && !direct.has(s1)) direct.set(s1, { kc, shift: true })
      }
    }
    return direct
  }

  private bindSlot(slot: ScratchSlot, keysym: number): void {
    const s = this.scratch
    if (!s) return
    if (slot.keysym) s.bySym.delete(slot.keysym)
    // same keysym on both shift levels so the Shift state cannot change the result
    this.L.XChangeKeyboardMapping(this.dpy, slot.kc, 2, [keysym, keysym], 1)
    slot.keysym = keysym
    slot.lastUse = Date.now()
    if (keysym) s.bySym.set(keysym, slot)
    this.remaps++
  }

  private tap(kc: number, shift: boolean): void {
    const L = this.L
    const shiftKc = shift ? this.shiftKeycode : null
    if (shiftKc !== null) L.XTestFakeKeyEvent(this.dpy, shiftKc, 1, 0)
    L.XTestFakeKeyEvent(this.dpy, kc, 1, 0)
    L.XTestFakeKeyEvent(this.dpy, kc, 0, 0)
    if (shiftKc !== null) L.XTestFakeKeyEvent(this.dpy, shiftKc, 0, 0)
  }

  /** Type arbitrary Unicode text. Keys held through key() are released first so that held modifiers
   *  cannot turn the text into shortcuts. Resolves to counts in code points. */
  async typeText(text: string): Promise<TypeTextResult> {
    if (this.closed) return { typed: 0, skipped: 0 }
    this.releaseKeys()
    const L = this.L
    const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
    const before = this.lockState()
    if (before.capsLock) this.setLockState({ capsLock: false }) // CapsLock would upper-case letters
    let typed = 0
    let skipped = 0
    try {
      const direct = this.snapshotLayout(before.group)
      const s = this.scratch
      if (!s) throw new Error('scratch keycode pool unavailable')
      this.shiftKeycode = this.keycodeFor('ShiftLeft')
      const items: TextItem[] = []
      for (const ch of String(text)) {
        const cp = ch.codePointAt(0) ?? 0
        if (cp === 0x0a) { items.push({ kc: KC_RETURN, shift: false }); continue }
        if (cp === 0x0d) continue
        if (cp === 0x09) { items.push({ kc: KC_TAB, shift: false }); continue }
        const sym = keysymForCodePoint(cp)
        if (!sym) { skipped++; continue }
        const d = direct.get(sym)
        items.push(d && (!d.shift || this.shiftKeycode !== null) ? d : { sym })
      }
      let i = 0
      while (i < items.length) {
        const it = items[i] as TextItem
        if ('kc' in it) {
          this.tap(it.kc, it.shift)
          typed++
          i++
          continue
        }
        const slot = s.bySym.get(it.sym)
        if (slot) {
          this.tap(slot.kc, false)
          slot.lastUse = Date.now()
          s.pool.splice(s.pool.indexOf(slot), 1)
          s.pool.push(slot) // most recently used goes last
          typed++
          i++
          continue
        }
        // Bind this character and as many upcoming unbound ones as there are recyclable keycodes.
        const wanted: number[] = []
        for (let j = i; j < items.length && wanted.length < s.pool.length; j++) {
          const next = items[j] as TextItem
          if ('sym' in next && !s.bySym.has(next.sym) && !wanted.includes(next.sym)) wanted.push(next.sym)
        }
        const now = Date.now()
        let boundCount = 0
        let wait = Infinity
        for (const candidate of [...s.pool]) { // least recently used first
          if (boundCount >= wanted.length) break
          const age = now - candidate.lastUse
          if (candidate.keysym && age < REMAP_GUARD_MS) {
            wait = Math.min(wait, REMAP_GUARD_MS - age)
            continue
          }
          this.bindSlot(candidate, wanted[boundCount++] as number)
        }
        if (boundCount) {
          L.XSync(this.dpy, 0)
          await sleep(REMAP_SETTLE_MS)
        } else if (wait === Infinity) {
          throw new Error('no unused keycodes available for text injection')
        } else {
          L.XFlush(this.dpy)
          await sleep(wait)
        }
        if (this.closed) return { typed, skipped }
      }
    } finally {
      if (!this.closed) {
        if (before.capsLock) this.setLockState({ capsLock: true })
        L.XSync(this.dpy, 0) // everything is at the server when the promise resolves
      }
    }
    return { typed, skipped }
  }

  // ---- housekeeping --------------------------------------------------------------------------

  private releaseKeys(): void {
    for (const kc of this.pressedKeys) this.L.XTestFakeKeyEvent(this.dpy, kc, 0, 0)
    this.pressedKeys.clear()
    this.L.XFlush(this.dpy)
  }

  releaseAll(): void {
    if (this.closed) return
    for (const n of this.pressedButtons) this.L.XTestFakeButtonEvent(this.dpy, n, 0, 0)
    this.pressedButtons.clear()
    this.scrollAcc.x = 0
    this.scrollAcc.y = 0
    this.releaseKeys()
  }

  /** Keycodes the X server currently considers down (diagnostics / tests). */
  keysDown(): number[] {
    const buf = new Uint8Array(32)
    this.L.XQueryKeymap(this.dpy, buf)
    const out: number[] = []
    for (let kc = 0; kc < 256; kc++) if ((buf[kc >> 3] ?? 0) & (1 << (kc & 7))) out.push(kc)
    return out
  }

  close(): void {
    if (this.closed) return
    this.releaseAll()
    if (this.scratch) { // give the borrowed keycodes back
      for (const slot of this.scratch.pool) {
        if (slot.keysym !== 0) this.L.XChangeKeyboardMapping(this.dpy, slot.kc, 2, [0, 0], 1)
      }
      this.L.XSync(this.dpy, 0)
    }
    this.closed = true
    this.L.XCloseDisplay(this.dpy)
    this.dpy = null
  }
}
