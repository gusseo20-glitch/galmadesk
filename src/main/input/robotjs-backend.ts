/**
 * FALLBACK input backend on top of @jitsi/robotjs (prebuilt N-API addon for linux, win32 and darwin).
 * Used when the koffi backend cannot load, or when GALMADESK_INPUT_BACKEND=robotjs.
 *
 * Limits compared with the koffi backends:
 *   - keys are addressed by name (keysym / VK / current-layout character), not by scancode;
 *   - no back/forward buttons (button() returns false for them);
 *   - Unicode text is only reliable on macOS and Windows (BMP); on Linux robotjs' typeString is wrong for
 *     everything except unshifted US keys, so text is handed to `xdotool type` when that tool exists.
 *
 * The Linux path was exercised in the input harness; the win32 and darwin branches are written from the
 * robotjs sources (src/mouse.c, src/keypress.c) and have NEVER been executed on those systems.
 */
import { execFile } from 'node:child_process'
import { DOM_CODE_MAP } from '@shared/keymap'
import { loadRobotjs, type NativeRequire, type RobotjsModule } from './native'
import { WHEEL_DELTA, type InjectorBackend, type Keymap, type MouseButtonName, type TypeTextResult } from './types'
import { DOUBLE_CLICK_MS, DOUBLE_CLICK_SLOP, MAC_PIXELS_PER_NOTCH } from './darwin-backend'

const MODIFIER_NAME: Readonly<Record<string, string>> = {
  ShiftLeft: 'shift', ShiftRight: 'shift', ControlLeft: 'control', ControlRight: 'control',
  AltLeft: 'alt', AltRight: 'alt', MetaLeft: 'command', MetaRight: 'command'
}

export type TextTyper = (text: string) => Promise<void>

/** Types text through `xdotool type` (Linux fallback only). */
export const xdotoolTyper = (display?: string): TextTyper => (text) =>
  new Promise<void>((resolve, reject) => {
    const env = display ? { ...process.env, DISPLAY: display } : process.env
    const child = execFile('xdotool', ['type', '--clearmodifiers', '--delay', '0', '--', text], { env }, (err) =>
      err ? reject(err) : resolve()
    )
    child.stdin?.end()
  })

export interface RobotjsBackendOptions {
  keymap?: Keymap
  platform?: NodeJS.Platform
  display?: string
  nativeRequire?: NativeRequire
  /** Test seam: replaces the native module. */
  robot?: RobotjsModule
  /** Test seam: Linux text typing. */
  typeViaTool?: TextTyper
  now?: () => number
}

export class RobotjsBackend implements InjectorBackend {
  readonly name = 'robotjs'
  private readonly platform: NodeJS.Platform
  private readonly keymap: Keymap
  private readonly robot: RobotjsModule
  private readonly typeViaTool: TextTyper
  private readonly now: () => number
  private readonly pressedKeys = new Map<string, string>()
  private readonly pressedButtons = new Set<string>()
  /** darwin only: modifier names to pass with every key event */
  private readonly heldMods = new Set<string>()
  private readonly scrollAcc = { x: 0, y: 0 }
  private pos: { x: number; y: number } | null = null
  /** darwin only: double-click synthesis */
  private lastClick: { button: string; t: number; x: number; y: number } | null = null
  private swallowUp: string | null = null
  private closed = false

  constructor(opts: RobotjsBackendOptions = {}) {
    this.platform = opts.platform ?? process.platform
    this.keymap = opts.keymap ?? DOM_CODE_MAP
    this.robot = opts.robot ?? loadRobotjs(opts.nativeRequire)
    this.now = opts.now ?? Date.now
    const display = opts.display ?? process.env['DISPLAY']
    this.typeViaTool = opts.typeViaTool ?? xdotoolTyper(display)
    this.robot.setMouseDelay(0) // the default is a blocking 10 ms sleep after every call
    this.robot.setKeyboardDelay(0)
    // robotjs opens ":0.0" first and only then $DISPLAY: pin it explicitly.
    if (this.platform === 'linux' && display) this.robot.setXDisplayName?.(display)
  }

  moveTo(x: number, y: number): void {
    if (this.closed) return
    const px = Math.round(x)
    const py = Math.round(y)
    this.pos = { x: px, y: py }
    // macOS needs "dragged" events while a button is held, otherwise apps do not see a drag.
    const held = this.pressedButtons.values().next().value
    if (this.platform === 'darwin' && held) this.robot.dragMouse(px, py, held)
    else this.robot.moveMouse(px, py)
  }

  button(button: MouseButtonName, down: boolean): boolean {
    if (this.closed) return false
    if (button !== 'left' && button !== 'middle' && button !== 'right') return false // robotjs has no X buttons
    if (this.platform === 'darwin') {
      // Events posted by mouseToggle carry no click count, so AppKit never sees a double click.
      // Synthesise it: second press within the double-click time at the same spot => mouseClick(button, true).
      if (down) {
        const p = this.pos ?? this.robot.getMousePos()
        const now = this.now()
        const last = this.lastClick
        const dbl =
          last !== null && last.button === button && now - last.t < DOUBLE_CLICK_MS &&
          Math.abs(p.x - last.x) < DOUBLE_CLICK_SLOP && Math.abs(p.y - last.y) < DOUBLE_CLICK_SLOP
        this.lastClick = dbl ? null : { button, t: now, x: p.x, y: p.y }
        if (dbl) {
          this.robot.mouseClick(button, true)
          this.swallowUp = button
          return true
        }
      } else if (this.swallowUp === button) {
        this.swallowUp = null
        return true
      }
    }
    if (down) this.pressedButtons.add(button)
    else this.pressedButtons.delete(button)
    this.robot.mouseToggle(down ? 'down' : 'up', button)
    return true
  }

  /** robotjs.scrollMouse(x, y): +y = up, +x = left; unit = notch (X11) / WHEEL_DELTA (Windows) / pixel (macOS). */
  scroll(dx: number, dy: number): void {
    if (this.closed) return
    const nz = (v: number): number => (v === 0 ? 0 : v)
    if (this.platform === 'win32') {
      this.robot.scrollMouse(nz(-Math.round(dx)), nz(-Math.round(dy)))
      return
    }
    if (this.platform === 'darwin') {
      const px = (v: number): number => nz(-Math.round((v * MAC_PIXELS_PER_NOTCH) / WHEEL_DELTA))
      this.robot.scrollMouse(px(dx), px(dy))
      return
    }
    const acc = this.scrollAcc
    if (dx && Math.sign(dx) !== Math.sign(acc.x)) acc.x = 0
    if (dy && Math.sign(dy) !== Math.sign(acc.y)) acc.y = 0
    acc.x += dx
    acc.y += dy
    const nx = Math.trunc(acc.x / WHEEL_DELTA)
    const ny = Math.trunc(acc.y / WHEEL_DELTA)
    acc.x -= nx * WHEEL_DELTA
    acc.y -= ny * WHEEL_DELTA
    if (nx || ny) this.robot.scrollMouse(nz(-nx), nz(-ny))
  }

  key(code: string, down: boolean): boolean {
    if (this.closed) return false
    const entry = Object.hasOwn(this.keymap, code) ? this.keymap[code] : undefined
    const name = entry ? entry.robotjs : null
    if (!name) return false
    if (down && this.pressedKeys.has(code) && this.platform === 'linux') return true // the X server auto-repeats
    try {
      if (this.platform === 'darwin') {
        // On macOS robotjs only sets event flags: held modifiers must be passed on every event.
        const mod = MODIFIER_NAME[code]
        if (mod) {
          if (down) this.heldMods.add(mod)
          else this.heldMods.delete(mod)
        }
        this.robot.keyToggle(name, down ? 'down' : 'up', [...this.heldMods])
      } else {
        this.robot.keyToggle(name, down ? 'down' : 'up')
      }
    } catch {
      return false // "Invalid key code specified": no such key on this OS
    }
    if (down) this.pressedKeys.set(code, name)
    else this.pressedKeys.delete(code)
    return true
  }

  async typeText(text: string): Promise<TypeTextResult> {
    if (this.closed) return { typed: 0, skipped: 0 }
    this.releaseKeys()
    const str = String(text)
    if (this.platform === 'darwin') {
      this.robot.typeString(str)
      return { typed: [...str].length, skipped: 0 }
    }
    if (this.platform === 'win32') {
      let typed = 0
      let skipped = 0
      for (let i = 0; i < str.length; i++) { // UTF-16 units: surrogates go out as two packets
        const u = str.charCodeAt(i)
        if (u === 0x0d) continue
        if (u === 0x0a) { this.robot.keyTap('enter'); typed++; continue }
        if (u === 0x09) { this.robot.keyTap('tab'); typed++; continue }
        if (u < 0x20 || (u >= 0x7f && u < 0xa0)) { skipped++; continue }
        this.robot.unicodeTap(u)
        typed++
      }
      return { typed, skipped }
    }
    // Linux: robotjs cannot type Unicode (unicodeTap truncates, no Shift for symbols).
    // eslint-disable-next-line no-control-regex
    const clean = str.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')
    const skipped = [...str].length - [...clean].length
    if (clean) await this.typeViaTool(clean)
    return { typed: [...clean].length, skipped }
  }

  private releaseKeys(): void {
    for (const code of [...this.pressedKeys.keys()]) this.key(code, false)
    this.pressedKeys.clear()
    this.heldMods.clear()
  }

  releaseAll(): void {
    if (this.closed) return
    for (const b of [...this.pressedButtons]) this.robot.mouseToggle('up', b)
    this.pressedButtons.clear()
    this.scrollAcc.x = 0
    this.scrollAcc.y = 0
    this.releaseKeys()
  }

  pointer(): { x: number; y: number } {
    const p = this.robot.getMousePos()
    return { x: p.x, y: p.y }
  }

  /** Windows: robotjs caches the virtual-screen metrics. */
  displaysChanged(): void {
    if (this.platform === 'win32') this.robot.updateScreenMetrics?.()
  }

  close(): void {
    if (this.closed) return
    this.releaseAll()
    this.closed = true
  }
}
