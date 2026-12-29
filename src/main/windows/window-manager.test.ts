/** WindowManager against a fake BrowserWindow that models visibility, bounds and lifetime. */
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const fake = vi.hoisted(() => ({ windows: [] as unknown[], nextId: 1 }))

vi.mock('electron', async () => {
  const { EventEmitter: Emitter } = await import('node:events')
  class Contents extends Emitter {
    id = fake.nextId++
    setWindowOpenHandler = vi.fn()
    send = vi.fn()
    isDestroyed = (): boolean => false
  }
  class BrowserWindow extends Emitter {
    webContents = new Contents()
    visible = false
    minimized = false
    destroyed = false
    onTop = false
    focused = false
    bounds: { x: number; y: number; width: number; height: number }
    options: Record<string, number | boolean | string | undefined>
    constructor(options: Record<string, number | boolean | string | undefined>) {
      super()
      this.options = options
      this.bounds = { x: Number(options['x'] ?? 0), y: Number(options['y'] ?? 0), width: Number(options['width'] ?? 100), height: Number(options['height'] ?? 100) }
      fake.windows.push(this)
    }
    loadURL = vi.fn(async (): Promise<void> => {})
    show(): void {
      this.visible = true
    }
    showInactive(): void {
      this.visible = true
    }
    hide(): void {
      this.visible = false
      this.emit('hide')
    }
    minimize(): void {
      this.minimized = true
      this.emit('minimize')
    }
    restore(): void {
      this.minimized = false
    }
    focus = vi.fn()
    isVisible = (): boolean => this.visible
    isMinimized = (): boolean => this.minimized
    isDestroyed = (): boolean => this.destroyed
    isFocused = (): boolean => this.focused
    isAlwaysOnTop = (): boolean => this.onTop
    setAlwaysOnTop(flag: boolean): void {
      this.onTop = flag
    }
    setFocusable = vi.fn()
    getContentBounds = (): object => ({ ...this.bounds })
    getBounds = (): object => ({ ...this.bounds })
    setContentBounds(bounds: { x: number; y: number; width: number; height: number }): void {
      this.bounds = { ...bounds }
    }
    /** What the user or the window system does. */
    close(): void {
      const event = { defaultPrevented: false, preventDefault(): void { this.defaultPrevented = true } }
      this.emit('close', event)
      if (!event.defaultPrevented) this.destroy()
    }
    destroy(): void {
      if (this.destroyed) return
      this.destroyed = true
      this.visible = false
      this.emit('closed')
    }
  }
  return {
    BrowserWindow,
    app: { isPackaged: false },
    screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 760 } }) }
  }
})

import { END_FLUSH_MS, INDICATOR_REASSERT_MS, WINDOW_SIZES } from '@shared/constants'
import type { WindowInfo } from '../services/types'
import { createWindowManager, type WindowManagerHandle } from './window-manager'

interface FakeWindow extends EventEmitter {
  webContents: EventEmitter & { id: number }
  options: Record<string, unknown>
  visible: boolean
  minimized: boolean
  destroyed: boolean
  onTop: boolean
  focused: boolean
  bounds: { x: number; y: number; width: number; height: number }
  hide(): void
  minimize(): void
  close(): void
  destroy(): void
  setAlwaysOnTop(flag: boolean): void
  setContentBounds(bounds: { x: number; y: number; width: number; height: number }): void
}

const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: (): never => log as never }
const windows = (): FakeWindow[] => fake.windows as FakeWindow[]
const live = (page: string): FakeWindow[] => windows().filter((w) => !w.destroyed && String((w as unknown as { loadURL: { mock: { calls: string[][] } } }).loadURL.mock.calls[0]?.[0]).endsWith(page))

let manager: WindowManagerHandle
let closed: WindowInfo[]
let mainClose: number
let quit: number

beforeEach(() => {
  vi.useFakeTimers()
  fake.windows.length = 0
  closed = []
  mainClose = 0
  quit = 0
  manager = createWindowManager({ preloadFile: '/preload.cjs', devServerUrl: null, e2e: false, log: log as never, theme: () => 'light', onMainCloseRequest: () => void mainClose++, onQuitRequest: () => void quit++ })
  manager.on('closed', (info) => void closed.push(info))
})
afterEach(() => {
  manager.destroyAll()
  vi.useRealTimers()
})

describe('windows', () => {
  it('every window is sandboxed, isolated, without node integration, and starts hidden', () => {
    manager.showMain()
    manager.openViewer('s1', 'x')
    manager.openAccept('s1')
    manager.openHost('s1')
    manager.openIndicator('s1')
    expect(windows()).toHaveLength(5)
    for (const window of windows()) {
      expect(window.options['webPreferences']).toMatchObject({ sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, preload: '/preload.cjs' })
      expect(window.options['show']).toBe(false)
    }
  })

  it('one window per role and session; opening again reuses it', () => {
    manager.openViewer('s1', 'x')
    manager.openViewer('s1', 'x')
    manager.openViewer('s2', 'y')
    expect(live('session.html')).toHaveLength(2)
    expect(manager.infoOf(windows()[0]!.webContents.id)).toEqual({ role: 'viewer', sessionId: 's1', webContentsId: windows()[0]!.webContents.id })
  })

  it('the host engine window is never shown; the indicator and the dialog are on top', () => {
    manager.openHost('s1')
    manager.openIndicator('s1')
    manager.openAccept('s1')
    for (const window of windows()) window.emit('ready-to-show')
    const [host, indicator, accept] = windows() as [FakeWindow, FakeWindow, FakeWindow]
    expect(host.visible).toBe(false)
    expect(indicator.visible && indicator.onTop).toBe(true)
    expect(accept.visible && accept.onTop).toBe(true)
    expect(indicator.options).toMatchObject({ focusable: false, skipTaskbar: true, frame: false })
    expect(manager.visibleBounds()).toHaveLength(2)
  })

  it('the indicator and the host window cannot be closed by the user; close() from the session manager does it', () => {
    manager.openIndicator('s1')
    manager.openHost('s1')
    for (const window of windows()) window.close()
    expect(windows().every((w) => !w.destroyed)).toBe(true)
    manager.close('indicator', 's1')
    manager.close('host', 's1')
    expect(windows().every((w) => w.destroyed)).toBe(true)
    expect(closed.map((info) => info.role)).toEqual(['indicator', 'host'])
  })

  it('A6: an indicator that gets hidden, minimised, moved or loses always-on-top comes back', () => {
    manager.openIndicator('s1')
    const indicator = windows()[0]!
    indicator.emit('ready-to-show')
    const home = { ...indicator.bounds }
    expect(home).toEqual({ x: 1280 - WINDOW_SIZES.indicator.width - 16, y: 760 - WINDOW_SIZES.indicator.height - 16, ...WINDOW_SIZES.indicator })

    indicator.hide()
    expect(indicator.visible).toBe(true)
    indicator.minimize()
    expect(indicator.minimized).toBe(false)
    indicator.setContentBounds({ ...home, x: 5000, y: 5000 })
    indicator.emit('moved')
    expect(indicator.bounds).toEqual(home)

    // changes that raise no event are caught by the periodic check
    indicator.visible = false
    indicator.setAlwaysOnTop(false)
    indicator.bounds = { ...home, x: -4000 }
    vi.advanceTimersByTime(INDICATOR_REASSERT_MS)
    expect(indicator.visible && indicator.onTop).toBe(true)
    expect(indicator.bounds).toEqual(home)

    // a layout change is the new place to keep
    manager.setIndicatorLayout('s1', 'collapsed')
    const collapsed = { ...indicator.bounds }
    expect(collapsed.width).toBe(WINDOW_SIZES.indicatorCollapsed.width)
    vi.advanceTimersByTime(INDICATOR_REASSERT_MS)
    expect(indicator.bounds).toEqual(collapsed)

    // once the session manager closes it, nothing brings it back
    manager.close('indicator', 's1')
    vi.advanceTimersByTime(INDICATOR_REASSERT_MS * 3)
    expect(indicator.destroyed && !indicator.visible).toBe(true)
    expect(live('indicator.html')).toHaveLength(0)
  })

  it('A6: an indicator destroyed from outside is reported as closed (the session manager decides what follows)', () => {
    manager.openIndicator('s1')
    windows()[0]!.destroy()
    expect(closed).toEqual([{ role: 'indicator', sessionId: 's1', webContentsId: windows()[0]!.webContents.id }])
    manager.openIndicator('s1')
    expect(live('indicator.html')).toHaveLength(1)
  })

  it('A9: a delayed close is cancelled when the same window is opened again', () => {
    manager.openAccept('s1')
    const dialog = windows()[0]!
    manager.close('accept', 's1', 2500)
    vi.advanceTimersByTime(1000)
    manager.openAccept('s1')
    vi.advanceTimersByTime(10_000)
    expect(dialog.destroyed).toBe(false)
    expect(windows()).toHaveLength(1)
    // without the re-open the delayed close happens
    manager.close('accept', 's1', END_FLUSH_MS)
    vi.advanceTimersByTime(END_FLUSH_MS)
    expect(dialog.destroyed).toBe(true)
    // and a window that is gone is created anew
    manager.openAccept('s1')
    expect(live('accept.html')).toHaveLength(1)
  })

  it('G4: Ctrl+W asks to close the main window and Ctrl+Q asks to quit; other chords and other windows do nothing', () => {
    manager.showMain()
    manager.openViewer('s1', 'x')
    const [main, viewer] = windows() as [FakeWindow, FakeWindow]
    const press = (window: FakeWindow, input: Record<string, unknown>): boolean => {
      let prevented = false
      window.webContents.emit('before-input-event', { preventDefault: () => (prevented = true) }, { type: 'keyDown', isAutoRepeat: false, alt: false, shift: false, control: false, meta: false, ...input })
      return prevented
    }
    const primary = process.platform === 'darwin' ? { meta: true } : { control: true }
    expect(press(main, { ...primary, code: 'KeyW' })).toBe(true)
    expect(mainClose).toBe(1)
    expect(main.destroyed).toBe(false) // the composition root decides
    expect(press(main, { ...primary, code: 'KeyQ' })).toBe(true)
    expect(quit).toBe(1)
    expect(press(main, { ...primary, shift: true, code: 'KeyW' })).toBe(false)
    expect(press(main, { code: 'KeyQ' })).toBe(false)
    expect(press(main, { ...primary, code: 'KeyQ', type: 'keyUp' })).toBe(false)
    expect(press(viewer, { ...primary, code: 'KeyQ' })).toBe(false)
    expect([mainClose, quit]).toEqual([1, 1])
  })

  it('navigation away from the app and new windows are refused', () => {
    manager.showMain()
    const contents = windows()[0]!.webContents as unknown as EventEmitter & { setWindowOpenHandler: { mock: { calls: [() => { action: string }][] } } }
    expect(contents.setWindowOpenHandler.mock.calls[0]![0]()).toEqual({ action: 'deny' })
    const navigate = (url: string): boolean => {
      let prevented = false
      contents.emit('will-navigate', { preventDefault: () => (prevented = true) }, url)
      return prevented
    }
    expect(navigate('https://example.com/')).toBe(true)
    expect(navigate('file:///etc/passwd')).toBe(true)
    expect(navigate('app://galmadesk/index.html')).toBe(false)
  })
})
