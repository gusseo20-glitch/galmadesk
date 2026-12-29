/**
 * Host-side input injector (Electron MAIN process).
 *
 *   const inj = createInputInjector()            // 'auto' backend
 *   inj.moveTo(x, y)            // OS screen coordinates (see ./types.ts)
 *   inj.button('left', true)    // 'left' | 'middle' | 'right' | 'back' | 'forward'
 *   inj.scroll(dx, dy)          // WHEEL_DELTA units (120 = one notch), +dy = down, +dx = right
 *   inj.key('KeyA', true)       // DOM KeyboardEvent.code; false if it cannot be injected
 *   await inj.typeText('ñ€你😀') // Unicode text, independent of the host layout
 *   inj.releaseAll()            // on disconnect / heartbeat loss / permission revoke / session end
 *   inj.close()
 *
 * Backends: 'koffi' = libX11/libXtst (Linux, validated), user32 SendInput (Windows) and CoreGraphics
 * (macOS) - the last two are written from primary sources and have NEVER been executed on their OS;
 * 'robotjs' = @jitsi/robotjs fallback. 'auto' tries koffi first and falls back to robotjs.
 * Selection: options.backend, else env GALMADESK_INPUT_BACKEND, else 'auto'.
 */
import { DOM_CODE_MAP } from '@shared/keymap'
import type { NativeRequire } from './native'
import {
  MOUSE_BUTTON_NAMES,
  WHEEL_DELTA,
  type InjectorBackend,
  type InputBackendChoice,
  type InputInjector,
  type Keymap,
  type MouseButtonName,
  type TypeTextResult
} from './types'
import { DarwinBackend } from './darwin-backend'
import { RobotjsBackend } from './robotjs-backend'
import { Win32Backend } from './win32-backend'
import { X11Backend } from './x11-backend'

export * from './types'
export { X11Backend } from './x11-backend'
export { Win32Backend } from './win32-backend'
export { DarwinBackend } from './darwin-backend'
export { RobotjsBackend } from './robotjs-backend'

/** UTF-16 code units accepted by one typeText() call. */
export const MAX_TEXT_LENGTH = 4096
/** Clamp per scroll() call: 40 notches. */
export const MAX_SCROLL_DELTA = WHEEL_DELTA * 40

const BUTTONS: ReadonlySet<string> = new Set(MOUSE_BUTTON_NAMES)

export interface CreateInputInjectorOptions {
  /** Default: env GALMADESK_INPUT_BACKEND, then 'auto'. */
  backend?: InputBackendChoice
  /** X display name (Linux); default $DISPLAY. */
  display?: string
  /** Default process.platform. */
  platform?: NodeJS.Platform
  keymap?: Keymap
  /** Called once when 'auto' had to fall back to robotjs. */
  onWarning?: (message: string) => void
  /** Environment to read GALMADESK_INPUT_BACKEND from; default process.env. */
  env?: Readonly<Record<string, string | undefined>>
  /** Test seam: replaces the built-in backend constructors. */
  backendFactories?: Partial<BackendFactories>
  /** Test seam: how the native addons are loaded. */
  nativeRequire?: NativeRequire
}

export interface BackendFactoryContext {
  platform: NodeJS.Platform
  keymap: Keymap
  display?: string
  nativeRequire?: NativeRequire
}
export interface BackendFactories {
  /** Returns null when there is no koffi backend for the platform. */
  koffi(ctx: BackendFactoryContext): InjectorBackend | null
  robotjs(ctx: BackendFactoryContext): InjectorBackend
}

const defaultFactories: BackendFactories = {
  koffi(ctx) {
    const common = { keymap: ctx.keymap, ...(ctx.nativeRequire ? { nativeRequire: ctx.nativeRequire } : {}) }
    if (ctx.platform === 'linux') return new X11Backend({ ...common, ...(ctx.display !== undefined ? { display: ctx.display } : {}) })
    if (ctx.platform === 'win32') return new Win32Backend(common)
    if (ctx.platform === 'darwin') return new DarwinBackend(common)
    return null
  },
  robotjs(ctx) {
    return new RobotjsBackend({
      keymap: ctx.keymap,
      platform: ctx.platform,
      ...(ctx.display !== undefined ? { display: ctx.display } : {}),
      ...(ctx.nativeRequire ? { nativeRequire: ctx.nativeRequire } : {})
    })
  }
}

/** Parses GALMADESK_INPUT_BACKEND / a config value; anything unknown means 'auto'. */
export function parseBackendChoice(value: unknown): InputBackendChoice {
  return value === 'koffi' || value === 'robotjs' ? value : 'auto'
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err))

function finite(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError(`${name} must be a finite number`)
  return value
}

/** Picks and constructs a backend. Throws when the requested backend (or, for 'auto', every backend) fails. */
export function selectBackend(options: CreateInputInjectorOptions = {}): InjectorBackend {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const want = options.backend ?? parseBackendChoice(env['GALMADESK_INPUT_BACKEND'])
  const factories: BackendFactories = { ...defaultFactories, ...options.backendFactories }
  const ctx: BackendFactoryContext = {
    platform,
    keymap: options.keymap ?? DOM_CODE_MAP,
    ...(options.display !== undefined ? { display: options.display } : {}),
    ...(options.nativeRequire ? { nativeRequire: options.nativeRequire } : {})
  }
  const errors: string[] = []
  if (want === 'auto' || want === 'koffi') {
    try {
      const backend = factories.koffi(ctx)
      if (backend) return backend
      errors.push(`koffi backend: not available on ${platform}`)
    } catch (err) {
      errors.push(`koffi backend: ${message(err)}`)
    }
    if (want === 'koffi') throw new Error(`no input backend available: ${errors.join('; ')}`)
  }
  try {
    const backend = factories.robotjs(ctx)
    if (errors.length) options.onWarning?.(`falling back to robotjs (${errors.join('; ')})`)
    return backend
  } catch (err) {
    errors.push(`robotjs backend: ${message(err)}`)
    throw new Error(`no input backend available: ${errors.join('; ')}`)
  }
}

/** Wraps a backend with argument validation, text serialisation and idempotent close. */
export function wrapBackend(backend: InjectorBackend, keymap: Keymap = DOM_CODE_MAP): InputInjector {
  let textQueue: Promise<unknown> = Promise.resolve()
  let closed = false
  const clamp = (v: number): number => Math.max(-MAX_SCROLL_DELTA, Math.min(MAX_SCROLL_DELTA, v))
  return {
    backendName: backend.name,
    backend,
    moveTo(x, y) {
      const fx = finite(x, 'x')
      const fy = finite(y, 'y')
      if (!closed) backend.moveTo(fx, fy)
    },
    button(button, down) {
      if (typeof button !== 'string' || !BUTTONS.has(button)) throw new RangeError(`unknown button ${JSON.stringify(button)}`)
      if (closed) return false
      return backend.button(button as MouseButtonName, !!down) !== false
    },
    scroll(dx, dy) {
      const fx = clamp(finite(dx, 'dx'))
      const fy = clamp(finite(dy, 'dy'))
      if (!closed) backend.scroll(fx, fy)
    },
    key(code, down) {
      if (closed || typeof code !== 'string' || !Object.hasOwn(keymap, code)) return false
      return backend.key(code, !!down)
    },
    typeText(text) {
      if (typeof text !== 'string') return Promise.reject(new TypeError('text must be a string'))
      if (text.length > MAX_TEXT_LENGTH) return Promise.reject(new RangeError(`text longer than ${MAX_TEXT_LENGTH} code units`))
      const run = (): Promise<TypeTextResult> | TypeTextResult => (closed ? { typed: 0, skipped: 0 } : backend.typeText(text))
      const p = textQueue.then(run, run)
      textQueue = p.catch(() => undefined)
      return p
    },
    releaseAll() {
      if (!closed) backend.releaseAll()
    },
    displaysChanged() {
      if (!closed) backend.displaysChanged?.()
    },
    close() {
      if (closed) return
      closed = true
      backend.close()
    }
  }
}

export function createInputInjector(options: CreateInputInjectorOptions = {}): InputInjector {
  return wrapBackend(selectBackend(options), options.keymap ?? DOM_CODE_MAP)
}
