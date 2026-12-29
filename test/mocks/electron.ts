// Hand-written fake of the parts of the "electron" module that the main process code touches.
// vitest.config.ts aliases the bare specifier "electron" to this file, so any source file can be
// imported in plain Node. Individual tests can still override with vi.mock('electron', ...).
import { EventEmitter } from 'node:events'
import { vi } from 'vitest'

let nextWebContentsId = 1

export class FakeWebContents extends EventEmitter {
  readonly id = nextWebContentsId++
  /** What `event.senderFrame` must be for a call to count as coming from this window's main frame. */
  mainFrame = { origin: 'app://galmadesk', url: 'app://galmadesk/index.html' }
  destroyed = false
  isDestroyed = (): boolean => this.destroyed
  executeJavaScript = vi.fn(async (_code: string): Promise<unknown> => undefined)
  send = vi.fn()
}

export class BrowserWindow extends EventEmitter {
  static instances: BrowserWindow[] = []
  static getAllWindows = (): BrowserWindow[] => BrowserWindow.instances
  readonly webContents = new FakeWebContents()
  readonly options: Record<string, unknown>
  loadURL = vi.fn(async (_url: string): Promise<void> => {})
  loadFile = vi.fn(async (_file: string): Promise<void> => {})
  show = vi.fn()
  close = vi.fn()
  constructor(options: Record<string, unknown> = {}) {
    super()
    this.options = options
    BrowserWindow.instances.push(this)
  }
}

class FakeApp extends EventEmitter {
  isPackaged = false
  getVersion = (): string => '0.0.0-test'
  getName = (): string => 'GalmaDesk'
  setName = vi.fn()
  getAppPath = (): string => process.cwd()
  getPath = (name: string): string => `/tmp/galmadesk-test/${name}`
  whenReady = (): Promise<void> => Promise.resolve()
  quit = vi.fn()
  exit = vi.fn()
}
export const app = new FakeApp()

class FakeIpcMain extends EventEmitter {
  readonly handlers = new Map<string, (...args: unknown[]) => unknown>()
  handle = (channel: string, fn: (...args: unknown[]) => unknown): void => {
    this.handlers.set(channel, fn)
  }
  removeHandler = (channel: string): void => {
    this.handlers.delete(channel)
  }
}
export const ipcMain = new FakeIpcMain()

export const nativeImage = {
  createFromPath: (_p: string) => ({ isEmpty: () => true })
}

// ───── additions for the platform services (M4): OS entry points with inert defaults ─────

class FakeScreen extends EventEmitter {
  displays = [{ id: 1, label: '', bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1, nativeOrigin: { x: 0, y: 0 } }]
  getAllDisplays = (): FakeScreen['displays'] => this.displays
  getPrimaryDisplay = (): FakeScreen['displays'][number] => this.displays[0]!
}
export const screen = new FakeScreen()

export const desktopCapturer = {
  getSources: vi.fn(async (_options: unknown): Promise<{ id: string; name: string; display_id: string }[]> => [{ id: 'screen:0:0', name: 'Screen 1', display_id: '1' }])
}

export const systemPreferences = {
  getMediaAccessStatus: vi.fn((_mediaType: string): string => 'granted'),
  isTrustedAccessibilityClient: vi.fn((_prompt: boolean): boolean => true)
}

export const shell = {
  openExternal: vi.fn(async (_url: string): Promise<void> => {}),
  showItemInFolder: vi.fn((_path: string): void => {})
}

export const clipboard = {
  text: '',
  readText: vi.fn(async (): Promise<string> => clipboard.text),
  writeText: vi.fn(async (text: string): Promise<void> => {
    clipboard.text = text
  })
}

export const dialog = {
  showOpenDialog: vi.fn(async (..._args: unknown[]): Promise<{ canceled: boolean; filePaths: string[] }> => ({ canceled: true, filePaths: [] }))
}

export const powerSaveBlocker = {
  started: new Set<number>(),
  nextId: 1,
  start: vi.fn((_type: string): number => {
    const id = powerSaveBlocker.nextId++
    powerSaveBlocker.started.add(id)
    return id
  }),
  stop: vi.fn((id: number): boolean => powerSaveBlocker.started.delete(id)),
  isStarted: vi.fn((id: number): boolean => powerSaveBlocker.started.has(id))
}

export function __resetElectronMock(): void {
  BrowserWindow.instances.length = 0
  ipcMain.handlers.clear()
  ipcMain.removeAllListeners()
  app.isPackaged = false
}

export default { app, BrowserWindow, ipcMain, nativeImage, screen, desktopCapturer, systemPreferences, shell, clipboard, dialog, powerSaveBlocker }
