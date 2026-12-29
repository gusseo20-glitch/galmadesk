// Launching the Electron app under test with Playwright, one instance per X display.
import { _electron, type ElectronApplication, type Page } from '@playwright/test';
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..');

/**
 * What to launch: the project directory, whose package.json "main" points at the built main entry
 * (out/main/index.js, produced by `npm run build`; `npm run test:e2e` builds first). Launching the
 * directory (not the script) matters: only then does the app see its own name and version.
 * Override with GALMADESK_E2E_MAIN to test another build (a directory with its own package.json).
 */
export const DEFAULT_MAIN = process.env.GALMADESK_E2E_MAIN ?? REPO_ROOT;

export interface LaunchOptions {
  /** X display the instance must appear on, e.g. ":140". */
  display: string;
  /** Short label used in logs and artifact names ("host", "viewer"). */
  label?: string;
  /** Main script or app directory. Default: DEFAULT_MAIN. */
  main?: string;
  /** Profile dir. Default: a fresh temp dir that is deleted on close(). */
  userDataDir?: string;
  /** Extra environment for the app (merged over process.env), e.g. GALMADESK_SERVER_URL, GALMADESK_LANG. */
  env?: Record<string, string>;
  /** Extra command-line args placed after the main script. */
  args?: string[];
  /**
   * Path of a packaged/alternative Electron binary. When set, Playwright does NOT inject its loader
   * (no deferred 'ready', no extra Chromium switches) and the app sees --inspect=0/--remote-debugging-port=0
   * in process.argv. Leave undefined for dev builds: Playwright then resolves `electron` from node_modules.
   */
  executablePath?: string;
  launchTimeoutMs?: number;
}

export interface AppInstance {
  label: string;
  display: string;
  app: ElectronApplication;
  /** ChildProcess of the main process (taken before close; app.process() throws after close). */
  proc: ChildProcess;
  pid: number;
  /** First window (the main window, role "main"), DOM content loaded. */
  home: Page;
  userDataDir: string;
  /** Everything the app wrote to stdout/stderr after launch() resolved + main/renderer console messages. */
  logs: string[];
  launchMs: number;
  /** Quits the app (app.quit() via Playwright), waits for process exit, removes a temp profile. Idempotent. */
  close(): Promise<void>;
}

/** Chromium noise that is expected in a container without D-Bus / GPU; filtered out of captured logs. */
const NOISE = /dbus\/(bus|object_proxy)\.cc|Failed to connect to the bus|org\.freedesktop\.DBus/;

export async function launchApp(options: LaunchOptions): Promise<AppInstance> {
  const label = options.label ?? `app${options.display}`;
  const ownsProfile = !options.userDataDir;
  const userDataDir = options.userDataDir ?? mkdtempSync(path.join(tmpdir(), `galmadesk-e2e-${label.replace(/\W/g, '')}-`));
  mkdirSync(userDataDir, { recursive: true });

  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    DISPLAY: options.display,           // <- the only thing that decides which X display the instance uses
    GALMADESK_E2E: '1',
    GALMADESK_USER_DATA: userDataDir,
    ELECTRON_ENABLE_LOGGING: '1',       // Chromium + renderer console to stderr
    ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
    ...options.env,
  };
  // Playwright deletes NODE_OPTIONS itself before spawning Electron (verified in 1.63.0 and 1.66.1);
  // doing it here too keeps the helper independent of that detail. Never leak a parent Wayland session either.
  delete env.NODE_OPTIONS;
  delete env.WAYLAND_DISPLAY;

  const t0 = performance.now();
  let app: ElectronApplication;
  try {
    app = await _electron.launch({
      ...(options.executablePath ? { executablePath: options.executablePath } : {}),
      // Playwright adds --no-sandbox on Linux by default (chromiumSandbox: false), plus --inspect=0 --remote-debugging-port=0.
      args: [options.main ?? DEFAULT_MAIN, `--user-data-dir=${userDataDir}`, ...(options.args ?? [])],
      cwd: REPO_ROOT,
      env,
      timeout: options.launchTimeoutMs ?? 30_000,
    });
  } catch (e) {
    // e.g. "Process failed to launch!" when the main script throws while loading; the message carries the process output.
    if (ownsProfile) rmSync(userDataDir, { recursive: true, force: true });
    throw e;
  }
  const launchMs = Math.round(performance.now() - t0);

  const proc = app.process();
  const logs: string[] = [];
  const push = (prefix: string) => (chunk: Buffer | string) => {
    for (const line of chunk.toString().split('\n')) {
      if (line.trim() && !NOISE.test(line)) logs.push(`[${label}:${prefix}] ${line}`);
    }
  };
  proc.stdout?.on('data', push('stdout'));
  proc.stderr?.on('data', push('stderr'));
  // Main-process console.* through the Node inspector. NOTE: like the stdout/stderr pipes above this only
  // sees output produced AFTER launch() resolved - lines printed while the app starts (e.g. in the 'ready'
  // handler) are consumed by Playwright. To see those: run with DEBUG=pw:browser, or let the app write a log file.
  app.on('console', (msg) => logs.push(`[${label}:main-console:${msg.type()}] ${msg.text()}`));
  // Renderer console + uncaught errors for every window, present and future.
  const hookPage = (page: Page) => {
    page.on('console', (msg) => logs.push(`[${label}:renderer-console:${msg.type()}] ${msg.text()}`));
    page.on('pageerror', (err) => logs.push(`[${label}:renderer-error] ${err.message}`));
    page.on('crash', () => logs.push(`[${label}:renderer-crash] ${page.url()}`));
  };
  app.windows().forEach(hookPage);
  app.on('window', hookPage);

  let closed = false;
  proc.once('exit', () => { closed = true; });
  const close = async () => {
    if (!closed) {
      closed = true;
      // app.close() == app.quit() in the main process + wait for the process to exit.
      await Promise.race([
        app.close().catch(() => undefined),
        new Promise((r) => setTimeout(r, 5_000)),
      ]);
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
    }
    if (ownsProfile) rmSync(userDataDir, { recursive: true, force: true });
  };

  // Race the first window against process exit: a main process that dies during startup then fails the
  // test in milliseconds with its log, instead of waiting for the firstWindow() timeout.
  let home: Page;
  try {
    home = await Promise.race([
      app.firstWindow(),
      new Promise<never>((_, reject) => proc.once('exit', (code, signal) =>
        reject(new Error(`${label}: app exited during startup (code=${code}, signal=${signal})\n${logs.join('\n')}`)))),
    ]);
    await home.waitForLoadState('domcontentloaded');
  } catch (e) {
    await close();     // never leave a half-started instance (or its temp profile) behind
    throw e;
  }

  return { label, display: options.display, app, proc, pid: proc.pid!, home, userDataDir, logs, launchMs, close };
}

export interface ScreenRect { x: number; y: number; width: number; height: number; centerX: number; centerY: number; }

/**
 * Where an element of an Electron window is in SCREEN (X root window) coordinates.
 * Uses BrowserWindow.getContentBounds() from the main process (the content area's screen rectangle,
 * frame/title bar excluded) plus the element's viewport rectangle. Both are in DIPs; on a display with
 * scale factor 1 (Xvfb default) DIPs == X pixels. `scale` is returned for HiDPI setups.
 */
export async function elementScreenRect(inst: Pick<AppInstance, 'app'>, page: Page, selector: string): Promise<ScreenRect & { scale: number }> {
  const win = await inst.app.browserWindow(page);
  const { content, scale } = await win.evaluate((w: any) => {
    const { screen } = process.getBuiltinModule('module').createRequire(process.execPath)('electron');
    const content = w.getContentBounds();
    return { content, scale: screen.getDisplayMatching(w.getBounds()).scaleFactor as number };
  });
  const box = await page.locator(selector).evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  });
  const x = Math.round((content.x + box.x) * scale);
  const y = Math.round((content.y + box.y) * scale);
  const width = Math.round(box.width * scale);
  const height = Math.round(box.height * scale);
  return { x, y, width, height, centerX: Math.round(x + width / 2), centerY: Math.round(y + height / 2), scale };
}

/**
 * Call this before sending OS-level KEYBOARD input (xdotool / the native injector) to a window.
 * Keys typed right after launch are silently lost (measured: 0/8 runs got all of "abc") until the
 * renderer has focused the target element; BrowserWindow.isFocused() alone is NOT a sufficient signal
 * (still 0/8), waiting for DOM focus is (8/8). We wait for both: the OS window focus (so the X server
 * routes keys to this window) and the DOM focus (so the renderer routes them to the element).
 */
export async function waitForKeyboardFocus(inst: Pick<AppInstance, 'app'>, page: Page, selector: string, timeoutMs = 10_000): Promise<void> {
  const win = await inst.app.browserWindow(page);
  const deadline = Date.now() + timeoutMs;
  while (!(await win.evaluate((w: any) => w.isFocused()))) {
    if (Date.now() > deadline) throw new Error('window did not get OS focus');
    await new Promise((r) => setTimeout(r, 25));
  }
  await page.waitForFunction((sel) => document.hasFocus() && document.activeElement === document.querySelector(sel), selector, { timeout: timeoutMs });
}

/**
 * Clicks something that closes its own window (a "Close" button calling window.close()).
 * A plain `await locator.click()` is flaky here: if the window disappears while Playwright is still
 * finishing the click, the call rejects with "Target page, context or browser has been closed"
 * (seen about once in a dozen runs on a loaded machine). That specific rejection means success.
 */
export async function clickToClose(page: Page, selector: string): Promise<void> {
  const closed = page.waitForEvent('close');
  await page.locator(selector).click().catch((e: Error) => {
    if (!/has been closed/.test(e.message)) throw e;
  });
  await closed;
}
