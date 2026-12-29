// The Android viewer in the e2e tests: the real web bundle of mobile/ (built into a private folder and
// served over HTTP on 127.0.0.1) in a Chromium with a phone viewport and touch input.
//
// What is NOT the real thing here: the Android shell. In the app the signaling socket is opened by
// Java code (the server refuses sockets that carry an Origin header, which every page socket does);
// here `installNativeShell` gives the page the same three functions, backed by the `ws` package in
// the test process. It moves text frames and nothing else; everything above it is the shipped code.
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import path from 'node:path';
import WebSocket from 'ws';
import { REPO_ROOT } from './app.ts';
import { findChromiumExecutable } from './sink.ts';

export interface MobileBundle {
  /** http://127.0.0.1:<port>/ */
  url: string;
  dir: string;
  close(): Promise<void>;
}

const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json' };

/** Builds mobile/ into a folder of its own (never mobile/dist) and serves it. */
export async function buildAndServeMobile(): Promise<MobileBundle> {
  const dir = path.join(REPO_ROOT, 'artifacts', 'stage', `mobile-${process.pid}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  const built = spawnSync(path.join(REPO_ROOT, 'node_modules', '.bin', 'vite'), ['build', '--config', path.join(REPO_ROOT, 'mobile', 'vite.config.ts'), '--outDir', dir, '--logLevel', 'warn'], { cwd: REPO_ROOT, env, encoding: 'utf8' });
  if (built.status !== 0) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error(`mobile bundle build failed:\n${built.stdout}\n${built.stderr}`);
  }
  const server: Server = createServer((req, res) => {
    const name = decodeURIComponent((req.url ?? '/').split('?')[0]!);
    const file = path.join(dir, name === '/' ? 'index.html' : name);
    if (!file.startsWith(dir + path.sep) || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-store' }).end(readFileSync(file));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return {
    url: `http://127.0.0.1:${address.port}/`,
    dir,
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * Stand-in for the Java side of the app: `GalmaDeskNative.wsOpen / wsSend / wsClose`, with events
 * delivered to `window.__galmadeskSocket(id, event, data)` in order.
 */
async function installNativeShell(context: BrowserContext): Promise<{ sockets: () => number; closeAll: () => void }> {
  const sockets = new Map<string, WebSocket>();
  const queues = new WeakMap<Page, Promise<unknown>>();
  const deliver = (page: Page, id: number, event: string, data: unknown): void => {
    const next = (queues.get(page) ?? Promise.resolve()).then(() =>
      page.isClosed() ? undefined : page.evaluate(([i, e, d]) => (window as any).__galmadeskSocket?.(i, e, d), [id, event, data] as const).catch(() => undefined));
    queues.set(page, next);
  };
  const key = (page: Page, id: number): string => `${(page as any)._guid ?? ''}:${id}`;
  // A page that is reloaded loses its sockets (the Android shell does the same in onPageStarted):
  // nothing of the old document may reach the new one.
  const generations = new WeakMap<Page, number>();
  context.on('page', (page) => {
    page.on('framenavigated', (frame) => {
      if (frame !== page.mainFrame()) return;
      generations.set(page, (generations.get(page) ?? 0) + 1);
      for (const [name, ws] of sockets) {
        if (!name.startsWith(`${(page as any)._guid ?? ''}:`)) continue;
        sockets.delete(name);
        ws.removeAllListeners();
        ws.on('error', () => undefined);
        ws.terminate();
      }
    });
  });
  await context.exposeBinding('__gdWsOpen', ({ page }, id: number, url: string) => {
    if (!/^wss?:\/\//.test(url)) return deliver(page, id, 'close', 1006);
    const generation = generations.get(page) ?? 0;
    const current = (): boolean => (generations.get(page) ?? 0) === generation;
    const ws = new WebSocket(url); // no Origin header, like the desktop app and the Android shell
    sockets.set(key(page, id), ws);
    ws.on('open', () => { if (current()) deliver(page, id, 'open', null); });
    ws.on('message', (data, isBinary) => { if (!isBinary && current()) deliver(page, id, 'message', data.toString('utf8')); });
    ws.on('error', () => undefined);
    ws.on('close', (code) => {
      if (!current()) return;
      if (sockets.get(key(page, id)) === ws) sockets.delete(key(page, id));
      deliver(page, id, 'close', code || 1006);
    });
  });
  await context.exposeBinding('__gdWsSend', ({ page }, id: number, text: string) => {
    const ws = sockets.get(key(page, id));
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(text);
  });
  await context.exposeBinding('__gdWsClose', ({ page }, id: number, code: number) => {
    const ws = sockets.get(key(page, id));
    sockets.delete(key(page, id));
    if (!ws) return;
    ws.removeAllListeners();
    ws.on('error', () => undefined);
    if (ws.readyState === WebSocket.CONNECTING) ws.terminate(); else ws.close(code >= 1000 && code < 5000 && code !== 1006 ? code : 1000);
  });
  await context.addInitScript(() => {
    const w = window as any;
    w.GalmaDeskNative = {
      wsOpen: (id: number, url: string) => void w.__gdWsOpen(id, url),
      wsSend: (id: number, text: string) => void w.__gdWsSend(id, text),
      wsClose: (id: number, code: number) => void w.__gdWsClose(id, code),
    };
  });
  return {
    sockets: () => sockets.size,
    closeAll: () => { for (const ws of sockets.values()) ws.terminate(); sockets.clear(); },
  };
}

export interface Phone {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  logs: string[];
  /** One finger down, held, up (a long press when `holdMs` >= 500). */
  press(point: { x: number; y: number }, holdMs: number): Promise<void>;
  /** Two fingers moving together by (dx, dy) in `steps` steps. */
  twoFingerDrag(center: { x: number; y: number }, dx: number, dy: number, steps?: number): Promise<void>;
  /** Two fingers around `center`, moving apart from `from` px to `to` px between them. */
  pinch(center: { x: number; y: number }, from: number, to: number, steps?: number): Promise<void>;
  /** One finger dragging from a to b. */
  drag(a: { x: number; y: number }, b: { x: number; y: number }, steps?: number): Promise<void>;
  /** Drops every signaling socket, as losing the network does. */
  dropNetwork(): void;
  close(): Promise<void>;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A phone-sized, touch-only Chromium showing the mobile bundle. */
export async function launchPhone(url: string, options: { viewport?: { width: number; height: number }; device?: string } = {}): Promise<Phone> {
  const executablePath = findChromiumExecutable();
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  const context = await browser.newContext({
    viewport: options.viewport ?? { width: 412, height: 915 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    locale: 'es-ES',
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36',
  });
  const shell = await installNativeShell(context);
  const page = await context.newPage();
  const logs: string[] = [];
  page.on('console', (msg) => logs.push(`[phone:${msg.type()}] ${msg.text()}`));
  page.on('pageerror', (err) => logs.push(`[phone:error] ${err.message}`));
  await page.goto(`${url}?device=${encodeURIComponent(options.device ?? 'Pixel 8')}`);
  const cdp: CDPSession = await context.newCDPSession(page);
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', points: Array<{ x: number; y: number }>) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map((p, id) => ({ x: p.x, y: p.y, id })) });
  return {
    browser, context, page, logs,
    async press(point, holdMs) {
      await touch('touchStart', [point]);
      await pause(holdMs);
      await touch('touchEnd', []);
    },
    async twoFingerDrag(center, dx, dy, steps = 6) {
      const at = (k: number) => [{ x: center.x - 30 + (dx * k) / steps, y: center.y + (dy * k) / steps }, { x: center.x + 30 + (dx * k) / steps, y: center.y + (dy * k) / steps }];
      await touch('touchStart', at(0));
      for (let k = 1; k <= steps; k++) { await touch('touchMove', at(k)); await pause(16); }
      await pause(350); // longer than a two-finger tap
      await touch('touchEnd', []);
    },
    async pinch(center, from, to, steps = 8) {
      const at = (k: number) => { const half = (from + ((to - from) * k) / steps) / 2; return [{ x: center.x - half, y: center.y }, { x: center.x + half, y: center.y }]; };
      await touch('touchStart', at(0));
      for (let k = 1; k <= steps; k++) { await touch('touchMove', at(k)); await pause(16); }
      await pause(350);
      await touch('touchEnd', []);
    },
    async drag(a, b, steps = 6) {
      await touch('touchStart', [a]);
      for (let k = 1; k <= steps; k++) { await touch('touchMove', [{ x: a.x + ((b.x - a.x) * k) / steps, y: a.y + ((b.y - a.y) * k) / steps }]); await pause(16); }
      await touch('touchEnd', []);
    },
    dropNetwork: () => shell.closeAll(),
    close: async () => { shell.closeAll(); await browser.close(); },
  };
}

/** Where a point of the remote screen (host pixels) is in the phone page, for the picture as shown now (zoom included). */
export async function remotePointOnPhone(page: Page, point: { x: number; y: number }): Promise<{ x: number; y: number }> {
  return page.getByTestId('viewer-video').evaluate((el, p) => {
    const video = el as HTMLVideoElement;
    const box = video.getBoundingClientRect();
    const scale = Math.min(box.width / video.videoWidth, box.height / video.videoHeight);
    const left = box.left + (box.width - video.videoWidth * scale) / 2;
    const top = box.top + (box.height - video.videoHeight * scale) / 2;
    return { x: left + (p.x + 0.5) * scale, y: top + (p.y + 0.5) * scale };
  }, point);
}
