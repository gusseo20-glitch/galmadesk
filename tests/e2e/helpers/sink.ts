// "Input sink": a page that records every trusted input event it receives, used as an independent
// observer when testing OS-level input injection (xdotool here, the host's native injector in GalmaDesk).
import { chromium, type Browser, type Page } from '@playwright/test';
import { existsSync } from 'node:fs';

export const SINK_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>Input Sink</title>
<style>
  /* user-select:none + the dragstart handler below matter: after a double click selects something, a
     mousedown+move inside the selection starts a NATIVE drag-and-drop and the page never sees mouseup. */
  html, body { margin: 0; padding: 0; font: 14px sans-serif; background: #e8f0e8; user-select: none; }
  #field { position: absolute; left: 40px; top: 30px; width: 300px; height: 30px; font-size: 16px; box-sizing: border-box; }
  #btn   { position: absolute; left: 40px; top: 80px; width: 120px; height: 40px; }
  #pad   { position: absolute; left: 200px; top: 80px; width: 300px; height: 200px; background: #b8c8f0; }
  #scroller { position: absolute; left: 40px; top: 300px; width: 460px; height: 100px; overflow: auto; background: #fff; }
  #scroller div { height: 2000px; }
</style></head>
<body>
  <input id="field" autofocus>
  <button id="btn">Button</button>
  <div id="pad"></div>
  <div id="scroller"><div>scroll me</div></div>
<script>
  window.__events = [];
  const rec = (type, e, extra) => window.__events.push(Object.assign({ type, trusted: e.isTrusted, target: e.target && (e.target.id || e.target.tagName) }, extra));
  for (const t of ['mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu', 'mousemove'])
    window.addEventListener(t, (e) => rec(t, e, { button: e.button, buttons: e.buttons, clientX: e.clientX, clientY: e.clientY, screenX: e.screenX, screenY: e.screenY, shift: e.shiftKey, ctrl: e.ctrlKey }), true);
  window.addEventListener('wheel', (e) => rec('wheel', e, { deltaX: e.deltaX, deltaY: e.deltaY, clientX: e.clientX, clientY: e.clientY }), { capture: true, passive: true });
  for (const t of ['keydown', 'keyup'])
    window.addEventListener(t, (e) => rec(t, e, { key: e.key, code: e.code, shift: e.shiftKey, ctrl: e.ctrlKey, alt: e.altKey, meta: e.metaKey, repeat: e.repeat }), true);
  document.getElementById('field').addEventListener('input', (e) => rec('input', e, { value: e.target.value }));
  window.addEventListener('dragstart', (e) => { e.preventDefault(); window.__events.push({ type: 'dragstart-prevented' }); }, true);
  window.addEventListener('focus', (e) => window.__events.push({ type: 'window-focus' }));
  window.addEventListener('blur', (e) => window.__events.push({ type: 'window-blur' }));
</script></body></html>`;

/** A Chromium binary usable for headed "sink" windows: the one matching the installed Playwright, else the image's preinstalled one. */
export function findChromiumExecutable(): string | undefined {
  if (process.env.GALMADESK_E2E_CHROMIUM) return process.env.GALMADESK_E2E_CHROMIUM;
  try {
    const p = chromium.executablePath();
    if (p && existsSync(p)) return undefined; // Playwright's own browser is installed: let it pick
  } catch { /* fall through */ }
  const fallback = `${process.env.PLAYWRIGHT_BROWSERS_PATH ?? ''}/chromium`;
  return existsSync(fallback) ? fallback : undefined;
}

export interface SinkOptions {
  display: string;
  /** Requested outer window position/size on the X display. */
  x?: number; y?: number; width?: number; height?: number;
}

export interface Sink {
  browser: Browser;
  page: Page;
  /** All recorded events, optionally filtered by type. */
  events(type?: string): Promise<any[]>;
  clear(): Promise<void>;
  close(): Promise<void>;
}

/** Launches a headed Chromium on the given X display showing the sink page. */
export async function launchChromiumSink(options: SinkOptions): Promise<Sink> {
  const { display, x = 100, y = 100, width = 800, height = 600 } = options;
  const executablePath = findChromiumExecutable();
  const browser = await chromium.launch({
    headless: false,
    ...(executablePath ? { executablePath } : {}),
    env: { ...(process.env as Record<string, string>), DISPLAY: display },
    args: [`--window-position=${x},${y}`, `--window-size=${width},${height}`],
  });
  // viewport: null => the page uses the real window size (no emulated viewport), so client coords map 1:1 to pixels.
  const context = await browser.newContext({ viewport: null });
  const page = await context.newPage();
  await page.setContent(SINK_HTML);
  await page.bringToFront();
  return {
    browser,
    page,
    events: (type) => page.evaluate((t) => (window as any).__events.filter((e: any) => !t || e.type === t), type),
    clear: () => page.evaluate(() => { (window as any).__events.length = 0; }),
    close: () => browser.close(),
  };
}

export interface ContentOrigin { x: number; y: number; method: string; }

/**
 * Screen position of the page's (0,0) client coordinate, derived from window metrics only:
 * screenX/Y is the outer window position, and everything Chromium draws above the page (tab strip,
 * toolbar, infobars) is outerHeight - innerHeight tall. Valid when the window has no side/bottom
 * borders (true for Chromium's own frame); cross-check with calibrateContentOrigin().
 */
export async function contentOriginFromMetrics(page: Page): Promise<ContentOrigin> {
  const m = await page.evaluate(() => ({ sx: window.screenX, sy: window.screenY, ow: window.outerWidth, oh: window.outerHeight, iw: window.innerWidth, ih: window.innerHeight }));
  return { x: m.sx + Math.round((m.ow - m.iw) / 2), y: m.sy + (m.oh - m.ih), method: 'metrics' };
}

/**
 * Screen position of the page's (0,0), measured with a real pointer event: move the OS pointer to a
 * screen point inside the page and read `event.screenX - event.clientX` from the trusted mousemove
 * the page receives. Independent of window decorations, browser UI and window-manager placement.
 * `move(x, y)` must move the real pointer (e.g. xdotool mousemove).
 */
export async function calibrateContentOrigin(page: Page, move: (x: number, y: number) => Promise<unknown>, guess: { x: number; y: number }, timeoutMs = 10_000): Promise<ContentOrigin> {
  await page.evaluate(() => {
    (window as any).__calib = null;
    window.addEventListener('mousemove', (e) => { if (e.isTrusted) (window as any).__calib = { sx: e.screenX, sy: e.screenY, cx: e.clientX, cy: e.clientY }; }, { capture: true });
  });
  // Keep nudging the pointer until the page reports a trusted mousemove. One move is not enough:
  //  - X only generates motion events when the pointer really moves (so alternate between two points);
  //  - right after launch the window may not be mapped yet, and a move made before that is never
  //    delivered (seen once in 66 runs on a loaded machine with a single attempt).
  const deadline = Date.now() + timeoutMs;
  for (let i = 0; ; i++) {
    const d = i % 2 === 0 ? 3 : 0;
    await move(guess.x + d, guess.y + d);
    for (let w = 0; w < 5; w++) {
      const c = (await page.evaluate(() => (window as any).__calib)) as { sx: number; sy: number; cx: number; cy: number } | null;
      if (c) return { x: c.sx - c.cx, y: c.sy - c.cy, method: 'calibrated' };
      await new Promise((r) => setTimeout(r, 40));
    }
    if (Date.now() > deadline) throw new Error(`calibrateContentOrigin: the page received no trusted mousemove within ${timeoutMs} ms`);
  }
}

/** Screen rectangle of an element given the content origin. */
export async function elementScreenRectIn(page: Page, selector: string, origin: { x: number; y: number }) {
  const r = await page.locator(selector).evaluate((el) => { const b = el.getBoundingClientRect(); return { x: b.x, y: b.y, width: b.width, height: b.height }; });
  const dpr = await page.evaluate(() => window.devicePixelRatio);
  const x = Math.round(origin.x + r.x * dpr), y = Math.round(origin.y + r.y * dpr);
  const width = Math.round(r.width * dpr), height = Math.round(r.height * dpr);
  return { x, y, width, height, centerX: Math.round(x + width / 2), centerY: Math.round(y + height / 2) };
}
