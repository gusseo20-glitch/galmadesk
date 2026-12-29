// The walking skeleton end to end: two real instances of the built app, each with its own profile on
// its own X display, and a real signaling server. Nothing here bypasses a security check: the test
// does what two people would do (type the id, compare the code, click Aceptar after its arm delay,
// move the real pointer, press real keys) and observes the result from the outside (an independent
// browser window on the host's display, the X server, the windows of each instance).
import type { Page } from '@playwright/test';
import { test, expect } from './fixtures.ts';
import {
  averageColor,
  calibrateContentOrigin,
  colorDistance,
  elementScreenRect,
  findWindowsByPid,
  remotePointOnViewerScreen,
  sampleVideo,
  startSignalingServer,
  waitForNoWindow,
  waitForWindow,
  windowsOfRole,
  xdotool,
  type AppInstance,
} from './helpers/index.ts';

const HOST_SCREEN = { width: 1280, height: 800 };
/** The observer window on the host's display: away from the session indicator (bottom-right corner). */
const SINK = { x: 30, y: 30, width: 820, height: 560 };
const PATCH_COLOR: [number, number, number] = [226, 32, 148];

const video = '[data-testid="viewer-video"]';

/** The host user reads the request and clicks Aceptar once the button is armed. */
async function acceptRequest(host: AppInstance, viewerPage: Page): Promise<string> {
  const dialog = await waitForWindow(host, 'accept');
  await expect(dialog.getByTestId('accept-dialog')).toBeVisible();
  const code = (await dialog.getByTestId('sas').innerText()).trim();
  expect(code).toMatch(/^\d{3} \d{3}$/);
  // the same six digits on both screens
  await expect(viewerPage.getByTestId('viewer-sas')).toHaveText(code);
  // Aceptar ignores clicks during its arm delay (and main refuses them): wait until it is armed.
  await expect(dialog.getByTestId('accept')).not.toHaveAttribute('aria-disabled', 'true', { timeout: 5_000 });
  await dialog.getByTestId('accept').click();
  return code;
}

test('a session between two instances: consent, video, pointer, keyboard, indicator, both ways of ending', async ({ stage }) => {
  test.setTimeout(180_000);

  // 1. a signaling server on a random port; A (host) and B (viewer), each on its own display and profile
  const server = await startSignalingServer();
  stage.onTeardown(() => server.close());
  const [displayA, displayB] = await Promise.all([stage.display('a', HOST_SCREEN), stage.display('b', { width: 1600, height: 1000 })]);
  const env = { GALMADESK_SERVER_URL: server.url, GALMADESK_LANG: 'es' };
  const [a, b] = await Promise.all([
    stage.launch({ display: displayA.display, label: 'a', env }),
    stage.launch({ display: displayB.display, label: 'b', env }),
  ]);
  const dump = (): string => [...a.logs.map((line) => `a| ${line}`), ...b.logs.map((line) => `b| ${line}`)].filter((line) => line.includes('[galmadesk]')).join('\n');
  /** On failure, the application logs of both instances are added to the error. */
  const withLogs = async <T>(what: string, promise: Promise<T>): Promise<T> => promise.catch((error: Error) => {
    error.message = `${what}: ${error.message}\n${dump()}`;
    throw error;
  });
  /** Visible top-level windows of A's process with the given width (X can report a window that is just going away: retried by the poll). */
  const visibleWindowsOfA = async (width: number): Promise<number> =>
    findWindowsByPid(displayA.display, a.pid).then((list) => list.filter((w) => w.mapState === 'IsViewable' && w.width === width).length, () => -1);

  // 2. both show an id and "En línea"
  for (const inst of [a, b]) {
    await expect(inst.home.getByTestId('my-id')).toHaveText(/^\d{3} \d{3} \d{3}$/, { timeout: 20_000 });
    await expect(inst.home.getByTestId('device-status')).toContainText('En línea');
  }
  const idA = (await a.home.getByTestId('my-id').innerText()).trim();
  const idB = (await b.home.getByTestId('my-id').innerText()).trim();
  expect(idA).not.toBe(idB);

  // The person at A puts the app out of the way (remote input never reaches GalmaDesk's own windows)
  // and has another program open: the observer window, with a patch of a known colour.
  await a.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.minimize());
  const sink = await stage.sink({ display: displayA.display, ...SINK });
  await sink.page.evaluate((color) => {
    const pad = document.getElementById('pad')!;
    pad.style.background = `rgb(${color.join(',')})`;
  }, PATCH_COLOR);
  const origin = await calibrateContentOrigin(sink.page, (x, y) => xdotool(displayA.display, 'mousemove', x, y), { x: SINK.x + 400, y: SINK.y + 300 });
  const onHostScreen = (clientX: number, clientY: number) => ({ x: origin.x + clientX, y: origin.y + clientY });
  const patch = onHostScreen(350, 180);   // centre of #pad
  const button = onHostScreen(100, 100);  // centre of #btn
  const field = onHostScreen(190, 45);    // centre of #field
  // the patch really is on A's screen
  await expect.poll(async () => colorDistance(await averageColor(displayA.display, { x: patch.x - 10, y: patch.y - 10, width: 20, height: 20 }), PATCH_COLOR)).toBeLessThan(6);

  // 3. B types A's id and connects; A's dialog shows the same security code; A accepts
  await b.home.getByTestId('remote-id').fill(idA);
  await b.home.getByTestId('connect').click();
  const viewerPage = await waitForWindow(b, 'viewer');
  await expect(viewerPage.getByTestId('viewer-root')).toHaveAttribute('data-phase', 'awaiting-auth', { timeout: 15_000 });
  // nothing of A's screen is captured or sent before consent: no host engine, no indicator
  expect(windowsOfRole(a, 'host')).toHaveLength(0);
  expect(windowsOfRole(a, 'indicator')).toHaveLength(0);
  const code1 = await acceptRequest(a, viewerPage);

  // 4. the indicator is on A's screen for as long as the session lives; B sees A's screen
  const indicator = await waitForWindow(a, 'indicator');
  await expect(indicator.getByTestId('indicator')).toBeVisible();
  await withLogs('connected', expect(viewerPage.getByTestId('viewer-root')).toHaveAttribute('data-phase', 'connected', { timeout: 40_000 }));
  await expect(viewerPage.getByTestId('viewer-root')).toHaveAttribute('data-video', '1', { timeout: 20_000 });
  await expect.poll(() => visibleWindowsOfA(340)).toBe(1);
  await waitForNoWindow(a, 'accept');

  // the colour patch of the observer window is found at the matching place of B's video
  await expect.poll(async () => {
    const sample = await sampleVideo(viewerPage, video, HOST_SCREEN, [patch]);
    return sample.colors[0] ? colorDistance(sample.colors[0], PATCH_COLOR) : 999;
  }, { timeout: 20_000 }).toBeLessThan(40);
  const frame = await sampleVideo(viewerPage, video, HOST_SCREEN, [patch]);
  expect({ width: frame.videoWidth, height: frame.videoHeight }).toEqual(HOST_SCREEN);

  // 5. pointer: a real click on B's video lands on A's screen at the matching coordinates (±2 px)
  const videoRect = await elementScreenRect(b, viewerPage, video);
  const toViewer = (point: { x: number; y: number }) => remotePointOnViewerScreen(point, HOST_SCREEN, videoRect);
  await sink.clear();
  const clickAt = toViewer(button);
  await xdotool(displayB.display, 'mousemove', clickAt.x, clickAt.y);
  await xdotool(displayB.display, 'click', 1);
  await withLogs('click', expect.poll(async () => (await sink.events('click')).length, { timeout: 10_000 }).toBe(1));
  const [click] = await sink.events('click');
  expect(click).toMatchObject({ trusted: true, target: 'btn', button: 0 });
  expect(Math.abs(click.screenX - button.x)).toBeLessThanOrEqual(2);
  expect(Math.abs(click.screenY - button.y)).toBeLessThanOrEqual(2);
  expect((await sink.events('mousedown')).length).toBe(1);
  expect((await sink.events('mouseup')).length).toBe(1);

  // 6. keyboard: the same physical keys arrive, in order, and none stays held
  const fieldAt = toViewer(field);
  await xdotool(displayB.display, 'mousemove', fieldAt.x, fieldAt.y);
  await xdotool(displayB.display, 'click', 1); // focuses B's video and, through the session, A's text field
  await expect.poll(() => sink.page.evaluate(() => document.activeElement?.id)).toBe('field');
  await expect.poll(() => viewerPage.evaluate(() => document.hasFocus() && (document.activeElement as HTMLElement | null)?.dataset['testid'])).toBe('viewer-video');
  await sink.clear();
  await xdotool(displayB.display, 'key', '--delay', 60, 'a', 'b', 'Return', 'Left', 'shift+c');
  const expectedDown = ['KeyA', 'KeyB', 'Enter', 'ArrowLeft', 'ShiftLeft', 'KeyC'];
  await withLogs('keys', expect.poll(async () => (await sink.events('keyup')).length, { timeout: 10_000 }).toBe(expectedDown.length));
  const downs = await sink.events('keydown');
  const ups = await sink.events('keyup');
  expect(downs.map((e) => e.code)).toEqual(expectedDown);
  expect(downs.every((e) => e.trusted && !e.repeat)).toBe(true);
  expect(downs.at(-1)).toMatchObject({ code: 'KeyC', key: 'C', shift: true });
  expect([...ups.map((e) => e.code)].sort()).toEqual([...expectedDown].sort());
  expect(await sink.page.evaluate(() => (document.getElementById('field') as HTMLInputElement).value)).toBe('aCb');
  // nothing is held on A afterwards: a key pressed locally arrives without modifiers
  await sink.clear();
  await xdotool(displayA.display, 'key', 'x');
  await expect.poll(async () => (await sink.events('keydown')).map((e) => [e.code, e.shift, e.ctrl, e.alt, e.meta])).toEqual([['KeyX', false, false, false, false]]);

  // 7a. B disconnects: A's indicator and host engine go away; B's window says the session ended
  await viewerPage.getByTestId('viewer-end').click();
  const ended = viewerPage.getByTestId('viewer-ended');
  await expect(ended).toBeVisible();
  await expect(ended).toHaveAttribute('data-outcome', 'ended');
  await expect(ended).toHaveAttribute('data-reason', 'hangup');
  await expect(ended).toHaveAttribute('data-by', 'local');
  await waitForNoWindow(a, 'indicator');
  await waitForNoWindow(a, 'host');
  await expect.poll(() => visibleWindowsOfA(340)).toBe(0);
  // input of the ended session no longer reaches A
  await sink.clear();
  await xdotool(displayB.display, 'mousemove', clickAt.x, clickAt.y);
  await xdotool(displayB.display, 'click', 1);
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(await sink.events('click')).toHaveLength(0);

  // 7b. a second session in the same window (new handshake, new code); this time A disconnects
  await viewerPage.getByTestId('viewer-retry').click();
  await expect(viewerPage.getByTestId('viewer-root')).toHaveAttribute('data-phase', 'awaiting-auth', { timeout: 15_000 });
  const code2 = await acceptRequest(a, viewerPage);
  expect(code2).not.toBe(code1);
  await expect(viewerPage.getByTestId('viewer-root')).toHaveAttribute('data-phase', 'connected', { timeout: 40_000 });
  await expect(viewerPage.getByTestId('viewer-root')).toHaveAttribute('data-video', '1', { timeout: 20_000 });
  const indicator2 = await waitForWindow(a, 'indicator');
  await indicator2.getByTestId('disconnect').click();
  await expect(ended).toBeVisible();
  await expect(ended).toHaveAttribute('data-outcome', 'ended');
  await expect(ended).toHaveAttribute('data-reason', 'hangup');
  await expect(ended).toHaveAttribute('data-by', 'remote');
  await waitForNoWindow(a, 'indicator');
  await waitForNoWindow(a, 'host');

  // 7c. A rejects the next request: B is told so, and nothing was captured
  await viewerPage.getByTestId('viewer-retry').click();
  const dialog = await waitForWindow(a, 'accept');
  await expect(dialog.getByTestId('accept-dialog')).toBeVisible();
  await dialog.getByTestId('reject').click();
  await expect(ended).toBeVisible();
  await expect(ended).toHaveAttribute('data-outcome', 'rejected');
  await expect(ended).toHaveAttribute('data-reason', 'declined');
  expect(windowsOfRole(a, 'host')).toHaveLength(0);
  expect(windowsOfRole(a, 'indicator')).toHaveLength(0);
  await waitForNoWindow(a, 'accept');
  // the click closes the window it is in
  await viewerPage.getByTestId('viewer-close').click().catch(() => undefined);
  await waitForNoWindow(b, 'viewer');

  // 7d. an id nobody has, and an incomplete one: a clear message at Home, no window
  const digits = idA.replace(/\s/g, '');
  let unknown = digits.slice(0, 8) + String((Number(digits[8]) + 1) % 10);
  if (unknown === idB.replace(/\s/g, '')) unknown = digits.slice(0, 8) + String((Number(digits[8]) + 2) % 10);
  await b.home.getByTestId('remote-id').fill(unknown);
  await b.home.getByTestId('connect').click();
  await expect(b.home.getByTestId('connect-error')).toHaveText('No encontramos ningún equipo con ese ID. Revisa los dígitos e inténtalo de nuevo.', { timeout: 10_000 });
  await b.home.getByTestId('remote-id').fill(digits.slice(0, 7));
  await b.home.getByTestId('connect').click({ force: true }).catch(() => undefined);
  await b.home.getByTestId('remote-id').press('Enter');
  await expect(b.home.getByTestId('connect-error')).toHaveText('Un ID tiene 9 dígitos.');
  expect(windowsOfRole(b, 'viewer')).toHaveLength(0);

  // both instances are still healthy and online
  for (const inst of [a, b]) {
    expect(inst.proc.exitCode).toBeNull();
    await expect(inst.home.getByTestId('device-status')).toContainText('En línea');
  }
  const errors = [...a.logs, ...b.logs].filter((line) => /renderer-error|renderer-crash|fatal/.test(line));
  expect(errors).toEqual([]);
});
