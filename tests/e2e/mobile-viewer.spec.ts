// The Android viewer against the REAL desktop app as host: the mobile web bundle (mobile/) runs in a
// touch-only Chromium with a phone viewport, registers on a real signaling server, connects by ID and
// goes through the same handshake as a desktop viewer. Nothing is bypassed on either side: the person
// at the host clicks Aceptar in the real dialog (or nobody does, with the password), and what the
// phone sends is observed by an independent browser window on the host's screen.
//
// Not covered here (no Android device or emulator on the test machine): the Android shell itself, i.e.
// the WebView and the Java socket. See tests/e2e/helpers/mobile.ts for what stands in for it.
import type { Page } from '@playwright/test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, expect } from './fixtures.ts';
import {
  acceptIncoming, buildAndServeMobile, calibrateContentOrigin, launchPhone, remotePointOnPhone, startSignalingServer, waitForNoWindow, waitForWindow, windowsOfRole, xdotool,
  type AppInstance, type MobileBundle, type Phone, type Sink,
} from './helpers/index.ts';
import { startServer } from '../../src/server/embed.ts';

const HOST_SCREEN = { width: 1280, height: 800 };
const OBSERVER_WINDOW = { x: 30, y: 30, width: 820, height: 560 };
const PASSWORD = 'tres tristes tigres';

let bundle: MobileBundle;
test.beforeAll(async () => { bundle = await buildAndServeMobile(); });
test.afterAll(async () => { await bundle?.close(); });

const root = (page: Page) => page.getByTestId('viewer-root');
/** GALMADESK_E2E_MOBILE_SHOTS=<folder>: keeps pictures of the phone's screen at the main steps. */
const shot = async (page: Page, name: string): Promise<void> => {
  const dir = process.env.GALMADESK_E2E_MOBILE_SHOTS;
  if (dir) await page.screenshot({ path: path.join(dir, `${name}.png`) });
};
const phase = (page: Page, value: string, timeout = 20_000): Promise<void> => expect(root(page)).toHaveAttribute('data-phase', value, { timeout });

async function hostOnline(host: AppInstance): Promise<string> {
  await expect(host.home.getByTestId('my-id')).toHaveText(/^\d{3} \d{3} \d{3}$/, { timeout: 20_000 });
  await expect(host.home.getByTestId('device-status')).toContainText('En línea');
  return (await host.home.getByTestId('my-id').innerText()).trim();
}

/** The person with the phone types the server address and waits for the phone's own ID. */
async function phoneOnline(phone: Phone, serverUrl: string): Promise<string> {
  const { page } = phone;
  await expect(page.getByTestId('home')).toHaveAttribute('data-ready', '1');
  await expect(page.getByTestId('device-status')).toHaveAttribute('data-state', 'unconfigured');
  await page.getByTestId('server-url').fill(serverUrl);
  await page.getByTestId('server-save').tap();
  await expect(page.getByTestId('device-status'), phone.logs.join('\n')).toHaveAttribute('data-state', 'online', { timeout: 15_000 });
  await expect(page.getByTestId('my-id')).toHaveText(/^\d{3} \d{3} \d{3}$/);
  return (await page.getByTestId('my-id').innerText()).trim();
}

async function dial(phone: Phone, id: string): Promise<void> {
  await phone.page.getByTestId('remote-id').fill(id);
  await expect(phone.page.getByTestId('remote-id')).toHaveValue(id); // grouped as typed: "123 456 789"
  await phone.page.getByTestId('connect').tap();
}

test('phone viewer: register, connect by ID, same code, Aceptar, video, touch, keyboard, chat, disconnect', async ({ stage }) => {
  test.setTimeout(240_000);
  const server = await startSignalingServer();
  stage.onTeardown(() => server.close());
  const displayA = await stage.display('a', HOST_SCREEN);
  const host = await stage.launch({ display: displayA.display, label: 'a', env: { GALMADESK_SERVER_URL: server.url, GALMADESK_LANG: 'es' } });
  const phone = await launchPhone(bundle.url);
  stage.onTeardown(() => phone.close());
  const { page } = phone;
  const dump = (): string => [...host.logs.filter((line) => line.includes('[galmadesk]')), ...phone.logs].join('\n');

  // ---- both devices register; each gets its own ID
  const idA = await hostOnline(host);
  const idPhone = await phoneOnline(phone, server.url);
  expect(idPhone).not.toBe(idA);
  const fingerprint = (await page.getByTestId('my-fingerprint').innerText()).trim();
  await shot(page, '01-home');
  expect(fingerprint).toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){4}$/);
  await host.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.minimize());

  // the phone cannot be a host: a desktop that dials its ID gets no session
  // (checked at the end, when the host is free again)

  // ---- connect by ID: the request reaches the host, both show the same code, the host user accepts
  await dial(phone, idA);
  await phase(page, 'awaiting-auth');
  const dialog = await waitForWindow(host, 'accept');
  await expect(dialog.getByTestId('accept-dialog')).toContainText('Pixel 8'); // who is calling, as the phone says
  await shot(page, '02-waiting');
  const code = await acceptIncoming(host, page);
  const indicator = await waitForWindow(host, 'indicator');
  await expect(indicator.getByTestId('indicator')).toBeVisible();
  await expect(root(page), dump()).toHaveAttribute('data-phase', 'connected', { timeout: 40_000 });
  await expect(root(page), dump()).toHaveAttribute('data-video', '1', { timeout: 20_000 });
  await expect(root(page)).toHaveAttribute('data-control', '1');
  await expect(page.getByTestId('viewer-sas-bar')).toContainText(code);
  await waitForNoWindow(host, 'accept');

  // ---- the picture is the host's screen, at the host's size
  const video = page.getByTestId('viewer-video');
  await expect.poll(() => video.evaluate((el) => [(el as HTMLVideoElement).videoWidth, (el as HTMLVideoElement).videoHeight]), { timeout: 15_000 }).toEqual([HOST_SCREEN.width, HOST_SCREEN.height]);

  // ---- an independent window on the host's screen records what really arrives there
  const sink: Sink = await stage.sink({ display: displayA.display, ...OBSERVER_WINDOW });
  const origin = await calibrateContentOrigin(sink.page, (x, y) => xdotool(displayA.display, 'mousemove', x, y), { x: OBSERVER_WINDOW.x + 400, y: OBSERVER_WINDOW.y + 300 });
  const onPhone = (clientX: number, clientY: number) => remotePointOnPhone(page, { x: origin.x + clientX, y: origin.y + clientY });
  const near = (value: number, target: number, tolerance = 4): boolean => Math.abs(value - target) <= tolerance;
  const lastClick = async () => (await sink.events('click')).at(-1) as { clientX: number; clientY: number; target: string; button: number } | undefined;

  // a tap is a left click at that very point of the remote screen
  await sink.clear();
  let p = await onPhone(100, 100);
  await page.touchscreen.tap(p.x, p.y);
  await expect.poll(async () => (await sink.events('click')).length, { timeout: 10_000, message: dump() }).toBe(1);
  let click = (await lastClick())!;
  expect(click.target).toBe('btn');
  expect([near(click.clientX, 100), near(click.clientY, 100)], `click at ${click.clientX},${click.clientY}`).toEqual([true, true]);
  // … and somewhere else: the pad, far from the first point
  await sink.clear();
  p = await onPhone(450, 250);
  await page.touchscreen.tap(p.x, p.y);
  await expect.poll(async () => (await sink.events('click')).length, { timeout: 10_000 }).toBe(1);
  click = (await lastClick())!;
  expect(click.target).toBe('pad');
  expect([near(click.clientX, 450), near(click.clientY, 250)], `click at ${click.clientX},${click.clientY}`).toEqual([true, true]);

  // two quick taps are a double click
  await sink.clear();
  p = await onPhone(300, 180);
  await page.touchscreen.tap(p.x, p.y);
  await page.touchscreen.tap(p.x + 2, p.y + 1);
  await expect.poll(async () => (await sink.events('dblclick')).length, { timeout: 10_000, message: dump() }).toBe(1);

  // a long press is a right click
  await sink.clear();
  p = await onPhone(350, 200);
  await phone.press(p, 700);
  await expect.poll(async () => (await sink.events('contextmenu')).map((e) => [e.target, e.button]), { timeout: 10_000, message: dump() }).toEqual([['pad', 2]]);
  await sink.page.keyboard.press('Escape').catch(() => undefined);
  await xdotool(displayA.display, 'key', 'Escape'); // closes the context menu of the observer

  // two fingers scroll what is under them
  await sink.clear();
  p = await onPhone(250, 350);
  await phone.twoFingerDrag(p, 0, -60);
  await expect.poll(async () => (await sink.events('wheel')).filter((e) => e.deltaY > 0).length, { timeout: 10_000, message: dump() }).toBeGreaterThan(0);
  expect((await sink.events('wheel')).every((e) => e.deltaY > 0 && e.target !== 'btn')).toBe(true);
  expect(await sink.events('click')).toHaveLength(0);

  // pinch to zoom in: the view changes, and a tap still lands on the point under the finger
  const stageBox = (await page.getByTestId('touch-stage').boundingBox())!;
  await shot(page, '03-session');
  await phone.pinch({ x: stageBox.x + stageBox.width / 2, y: stageBox.y + stageBox.height / 2 }, 80, 240);
  await expect.poll(() => page.getByTestId('touch-stage').getAttribute('data-zoom').then(Number)).toBeGreaterThan(1.5);
  await sink.clear();
  p = await onPhone(450, 250);
  expect(p.x > stageBox.x && p.x < stageBox.x + stageBox.width && p.y > stageBox.y && p.y < stageBox.y + stageBox.height, 'the pad is in view while zoomed').toBe(true);
  await page.touchscreen.tap(p.x, p.y);
  await expect.poll(async () => (await sink.events('click')).length, { timeout: 10_000 }).toBe(1);
  click = (await lastClick())!;
  expect([click.target, near(click.clientX, 450), near(click.clientY, 250)], `zoomed click at ${click.clientX},${click.clientY}`).toEqual(['pad', true, true]);
  // one finger now moves the view, it does not click or move the remote pointer
  await sink.clear();
  await phone.drag({ x: stageBox.x + 200, y: stageBox.y + 300 }, { x: stageBox.x + 150, y: stageBox.y + 300 });
  await page.waitForTimeout(400);
  expect((await sink.events()).filter((e) => ['click', 'mousedown', 'mousemove'].includes(e.type))).toEqual([]);
  await page.getByTestId('zoom-reset').tap();
  await expect(page.getByTestId('touch-stage')).toHaveAttribute('data-zoom', '1.00');
  await expect(page.getByTestId('zoom-reset')).toHaveCount(0);

  // ---- the on-screen keyboard: text, Backspace, Enter, special keys, a shortcut
  p = await onPhone(190, 45);
  await page.touchscreen.tap(p.x, p.y);
  await expect.poll(() => sink.page.evaluate(() => document.activeElement?.id), { timeout: 10_000 }).toBe('field');
  await page.getByTestId('toggle-keyboard').tap();
  await expect(root(page)).toHaveAttribute('data-keyboard', 'open');
  await expect(page.getByTestId('keys-bar')).toBeVisible();
  await shot(page, '04-keyboard');
  const value = () => sink.page.evaluate(() => (document.getElementById('field') as HTMLInputElement).value);
  await page.keyboard.insertText('hola Mundo 42'); // what an Android keyboard does: it edits the field
  await expect.poll(value, { timeout: 15_000, message: dump() }).toBe('hola Mundo 42');
  await page.keyboard.insertText(' año €');
  await expect.poll(value, { timeout: 15_000 }).toBe('hola Mundo 42 año €');
  // the keyboard's delete key removes one character on the other side
  await page.getByTestId('soft-input').evaluate((el) => {
    const field = el as HTMLTextAreaElement;
    field.setRangeText('', field.value.length - 1, field.value.length, 'end');
    field.dispatchEvent(new InputEvent('input', { inputType: 'deleteContentBackward', bubbles: true }));
  });
  await expect.poll(value, { timeout: 10_000 }).toBe('hola Mundo 42 año ');
  // an autocorrection replaces the end of what was typed
  await page.keyboard.insertText('qeu');
  await expect.poll(value, { timeout: 10_000 }).toBe('hola Mundo 42 año qeu');
  await page.getByTestId('soft-input').evaluate((el) => {
    const field = el as HTMLTextAreaElement;
    field.setRangeText('que', field.value.length - 3, field.value.length, 'end');
    field.dispatchEvent(new InputEvent('input', { inputType: 'insertReplacementText', bubbles: true }));
  });
  await expect.poll(value, { timeout: 10_000, message: dump() }).toBe('hola Mundo 42 año que');
  // special keys of the bar, and tapping the picture does not close the keyboard
  await sink.clear();
  await page.getByTestId('key-left').tap();
  await page.getByTestId('key-esc').tap();
  await expect.poll(async () => (await sink.events('keydown')).map((e) => e.code), { timeout: 10_000 }).toEqual(['ArrowLeft', 'Escape']);
  // Ctrl armed + "a" = Ctrl+A on the host, once
  await sink.clear();
  await page.getByTestId('key-ctrl').tap();
  await expect(page.getByTestId('key-ctrl')).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.insertText('a');
  await expect.poll(async () => (await sink.events('keydown')).map((e) => [e.code, e.ctrl]), { timeout: 10_000, message: dump() }).toEqual([['ControlLeft', true], ['KeyA', true]]);
  await expect.poll(async () => (await sink.events('keyup')).length, { timeout: 10_000 }).toBe(2);
  await expect(page.getByTestId('key-ctrl')).toHaveAttribute('aria-pressed', 'false');
  expect(await value()).toBe('hola Mundo 42 año que'); // "a" was a shortcut, not text
  // Ctrl+Alt+Supr
  await sink.clear();
  await page.getByTestId('key-cad').tap();
  await expect.poll(async () => (await sink.events('keydown')).map((e) => e.code).sort(), { timeout: 10_000, message: dump() }).toEqual(['AltLeft', 'ControlLeft', 'Delete']);
  await expect.poll(async () => (await sink.events('keyup')).length, { timeout: 10_000 }).toBe(3);
  // Enter
  await sink.clear();
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await sink.events('keydown')).map((e) => e.code), { timeout: 10_000 }).toEqual(['Enter']);
  await expect(root(page)).toHaveAttribute('data-keyboard', 'open');
  await page.getByTestId('toggle-keyboard').tap();
  await expect(root(page)).toHaveAttribute('data-keyboard', 'closed');
  await expect(page.getByTestId('keys-bar')).toHaveCount(0);

  // ---- trackpad mode: dragging moves the remote pointer, a tap clicks where the pointer is
  await page.getByTestId('toggle-touch-mode').tap();
  await expect(root(page)).toHaveAttribute('data-touch-mode', 'trackpad');
  await expect(page.getByTestId('trackpad-cursor')).toBeVisible();
  await shot(page, '05-trackpad');
  p = await onPhone(100, 100);
  await page.touchscreen.tap(p.x, p.y); // (in trackpad mode this clicks at the pointer, wherever the finger is)
  await sink.clear();
  await phone.drag({ x: stageBox.x + 100, y: stageBox.y + 500 }, { x: stageBox.x + 130, y: stageBox.y + 500 });
  await expect.poll(async () => (await sink.events('mousemove')).length, { timeout: 10_000, message: dump() }).toBeGreaterThan(0);
  const moved = (await sink.events('mousemove')).at(-1) as { clientX: number; clientY: number };
  await sink.clear();
  await page.touchscreen.tap(stageBox.x + 300, stageBox.y + 700); // far from the pointer, even outside the picture
  await expect.poll(async () => (await sink.events('click')).length, { timeout: 10_000 }).toBe(1);
  click = (await lastClick())!;
  expect([near(click.clientX, moved.clientX, 2), near(click.clientY, moved.clientY, 2)], `trackpad click at ${click.clientX},${click.clientY} after move to ${moved.clientX},${moved.clientY}`).toEqual([true, true]);
  await page.getByTestId('toggle-touch-mode').tap();
  await expect(root(page)).toHaveAttribute('data-touch-mode', 'direct');

  // ---- chat, both ways
  await page.getByTestId('toggle-chat').tap();
  await expect(page.getByTestId('viewer-chat')).toBeVisible();
  await page.getByTestId('viewer-chat-input').fill('Hola desde el móvil ñ 😀');
  await page.getByTestId('viewer-chat-send').tap();
  await expect(page.getByTestId('viewer-chat-log')).toContainText('Hola desde el móvil ñ 😀');
  await expect(indicator.getByTestId('indicator')).toHaveAttribute('data-layout', 'chat', { timeout: 10_000 });
  await expect(indicator.getByTestId('chat'), dump()).toContainText('Hola desde el móvil ñ 😀', { timeout: 10_000 });
  await indicator.getByTestId('chat-input').fill('Te leo. Adelante.');
  await indicator.getByTestId('chat-send').click();
  await expect(page.getByTestId('viewer-chat-log'), dump()).toContainText('Te leo. Adelante.', { timeout: 10_000 });
  await shot(page, '06-chat');
  await page.getByRole('button', { name: 'Cerrar el chat' }).tap();
  await expect(page.getByTestId('viewer-chat')).toHaveCount(0);
  await indicator.getByTestId('chat-input').fill('¿Sigues ahí?');
  await indicator.getByTestId('chat-send').click();
  await expect(page.getByTestId('toggle-chat')).toHaveAttribute('data-unread', '1', { timeout: 10_000 });

  // ---- the session is still the same one, and nothing went wrong in the page
  await expect(root(page)).toHaveAttribute('data-connection', 'open');
  expect(phone.logs.filter((line) => line.startsWith('[phone:error]'))).toEqual([]);
  expect(host.logs.filter((line) => /renderer-error|renderer-crash|fatal/.test(line))).toEqual([]);

  // ---- disconnect from the phone: the host's indicator goes away, the phone is back at Home
  await page.getByTestId('viewer-end').tap();
  await expect(page.getByTestId('viewer-ended')).toBeVisible();
  await expect(page.getByTestId('viewer-ended')).toHaveAttribute('data-outcome', 'ended');
  await shot(page, '07-ended');
  await waitForNoWindow(host, 'indicator');
  await waitForNoWindow(host, 'host');
  await page.getByTestId('viewer-close').tap();
  await expect(page.getByTestId('home')).toBeVisible();
  await expect(page.getByTestId(`recent-${idA.replace(/\s/g, '')}`)).toBeVisible();
  // nothing the phone does reaches the host any more
  await sink.clear();
  await page.touchscreen.tap(200, 400);
  await page.waitForTimeout(500);
  expect((await sink.events()).filter((e) => ['click', 'mousedown', 'keydown'].includes(e.type))).toEqual([]);

  // ---- the phone is never a host: dialling its ID from the desktop gets no session
  await host.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.restore());
  await host.home.getByTestId('remote-id').fill(idPhone);
  await host.home.getByTestId('connect').click();
  await page.waitForTimeout(3_000);
  await expect(page.getByTestId('home')).toBeVisible();
  await expect(page.getByTestId('viewer-root')).toHaveCount(0);
  for (const viewer of windowsOfRole(host, 'viewer')) await expect(viewer.getByTestId('viewer-root')).not.toHaveAttribute('data-phase', 'awaiting-auth');
  for (const viewer of windowsOfRole(host, 'viewer')) await expect(viewer.getByTestId('viewer-root')).not.toHaveAttribute('data-phase', 'connected');

  // ---- the identity survives a restart of the app: same ID, same fingerprint, the key not readable
  await page.reload();
  await expect(page.getByTestId('device-status')).toHaveAttribute('data-state', 'online', { timeout: 15_000 });
  await expect(page.getByTestId('my-id')).toHaveText(idPhone);
  await expect(page.getByTestId('my-fingerprint')).toHaveText(fingerprint);
  await expect(page.getByTestId('server-url')).toHaveValue(server.url);
  const stored = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => { const r = indexedDB.open('galmadesk'); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
    const get = (key: string) => new Promise<any>((resolve, reject) => { const r = db.transaction('kv').objectStore('kv').get(key); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
    const identity = await get('identity');
    const exported = await crypto.subtle.exportKey('pkcs8', identity.privateKey).then(() => 'exported', () => 'refused');
    return { type: identity.privateKey.type, extractable: identity.privateKey.extractable, exported, local: JSON.stringify({ ...localStorage }), peers: JSON.stringify(await get('peers')) };
  });
  expect(stored).toMatchObject({ type: 'private', extractable: false, exported: 'refused', local: '{}' });
  expect(stored.peers).toContain(idA.replace(/\s/g, ''));
});

test('phone viewer: password access (wrong, then right) without anyone at the host', async ({ stage }) => {
  test.setTimeout(240_000);
  const server = await startSignalingServer();
  stage.onTeardown(() => server.close());
  const displayA = await stage.display('a', HOST_SCREEN);
  const host = await stage.launch({ display: displayA.display, label: 'a', env: { GALMADESK_SERVER_URL: server.url, GALMADESK_LANG: 'es' } });
  const phone = await launchPhone(bundle.url);
  stage.onTeardown(() => phone.close());
  const { page } = phone;
  const dump = (): string => [...host.logs.filter((line) => line.includes('[galmadesk]')), ...phone.logs].join('\n');
  const idA = await hostOnline(host);
  await phoneOnline(phone, server.url);

  // the person at the host sets a password in Ajustes › Seguridad (the real UI)
  await host.home.getByTestId('open-settings').click();
  await host.home.locator('[data-nav="security"]').click();
  const allow = host.home.getByRole('switch', { name: 'Permitir acceso con contraseña' });
  await allow.click();
  await host.home.getByTestId('password-new').fill(PASSWORD);
  await host.home.getByTestId('password-repeat').fill(PASSWORD);
  await host.home.getByTestId('password-save').click();
  await expect(allow).toHaveAttribute('aria-checked', 'true', { timeout: 15_000 });

  await dial(phone, idA);
  await phase(page, 'awaiting-auth');
  await waitForWindow(host, 'accept'); // the host shows its dialog, and nobody touches it
  await page.getByTestId('viewer-use-password').tap();
  await expect(page.getByTestId('viewer-password')).toBeVisible();
  await expect(page.getByTestId('viewer-password-remember')).toBeHidden(); // the phone never stores passwords
  await shot(page, '08-password');

  // wrong password: an error from the host, no session
  await page.getByTestId('viewer-password-input').fill('no es esta la clave');
  await page.getByTestId('viewer-password-submit').tap();
  await expect(page.getByTestId('viewer-password'), dump()).toHaveAttribute('data-status', 'wrong', { timeout: 30_000 });
  await expect(page.getByTestId('viewer-password-error')).toContainText('Contraseña incorrecta');
  expect(windowsOfRole(host, 'indicator')).toHaveLength(0);
  expect(windowsOfRole(host, 'host')).toHaveLength(0);

  // the right one: the session starts by itself, with the indicator on the host's screen
  await page.getByTestId('viewer-password-input').fill(PASSWORD);
  await page.getByTestId('viewer-password-submit').tap();
  const indicator = await waitForWindow(host, 'indicator', { timeoutMs: 40_000 });
  await expect(indicator.getByTestId('indicator')).toBeVisible();
  await expect(root(page), dump()).toHaveAttribute('data-phase', 'connected', { timeout: 40_000 });
  await expect(root(page), dump()).toHaveAttribute('data-video', '1', { timeout: 20_000 });
  await waitForNoWindow(host, 'accept');
  await expect.poll(() => page.getByTestId('viewer-video').evaluate((el) => (el as HTMLVideoElement).videoWidth)).toBe(HOST_SCREEN.width);

  // the host user ends it from the indicator: the phone says who ended it
  await indicator.getByTestId('disconnect').click();
  await expect(page.getByTestId('viewer-ended')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('viewer-close').tap();
  await expect(page.getByTestId('home')).toBeVisible();
  // nothing about the password was kept
  const kept = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => { const r = indexedDB.open('galmadesk'); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
    const all = await new Promise<any[]>((resolve, reject) => { const r = db.transaction('kv').objectStore('kv').getAll(); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
    return JSON.stringify(all.map((entry) => (entry && entry.privateKey ? { publicKey: 'x' } : entry))) + JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage });
  });
  expect(kept).not.toContain('tigres');
  expect(phone.logs.filter((line) => line.startsWith('[phone:error]'))).toEqual([]);
});

test('phone viewer: a device whose key no longer matches the pinned one is blocked before anything is sent to it', async ({ stage }) => {
  test.setTimeout(240_000);
  // A signaling server whose registry the test can rewrite: it plays the server (or an attacker in its
  // place) that now hands the known ID to ANOTHER key.
  const dataDir = mkdtempSync(path.join(tmpdir(), 'galmadesk-e2e-mobile-server-'));
  let server = await startServer({ host: '127.0.0.1', port: 0, dataDir, log: () => undefined });
  const port = server.port;
  const url = `ws://127.0.0.1:${port}/ws`;
  stage.onTeardown(async () => { await server.close().catch(() => undefined); rmSync(dataDir, { recursive: true, force: true }); });

  const [displayA, displayC] = await Promise.all([stage.display('a', HOST_SCREEN), stage.display('c', HOST_SCREEN)]);
  const env = { GALMADESK_SERVER_URL: url, GALMADESK_LANG: 'es' };
  const real = await stage.launch({ display: displayA.display, label: 'a', env });
  const other = await stage.launch({ display: displayC.display, label: 'c', env });
  const phone = await launchPhone(bundle.url);
  stage.onTeardown(() => phone.close());
  const { page } = phone;
  const idReal = await hostOnline(real);
  const idOther = await hostOnline(other);
  await phoneOnline(phone, url);

  // first contact with the real device: accepted, connected, key pinned
  await dial(phone, idReal);
  await phase(page, 'awaiting-auth');
  await acceptIncoming(real, page);
  await phase(page, 'connected', 40_000);
  await page.getByTestId('viewer-end').tap();
  await page.getByTestId('viewer-close').tap();
  await expect(page.getByTestId('home')).toBeVisible();
  await waitForNoWindow(real, 'indicator');

  // the server now says that this ID belongs to the other machine's key
  await real.close();
  await server.close();
  const file = path.join(dataDir, 'registry.json');
  const registry = JSON.parse(readFileSync(file, 'utf8')) as { devices: [string, string, number, number][] };
  const digits = (id: string): string => id.replace(/\s/g, '');
  const a = registry.devices.find((device) => device[0] === digits(idReal))!;
  const c = registry.devices.find((device) => device[0] === digits(idOther))!;
  [a[0], c[0]] = [c[0], a[0]];
  writeFileSync(file, JSON.stringify(registry));
  server = await startServer({ host: '127.0.0.1', port, dataDir, log: () => undefined });
  await expect(other.home.getByTestId('my-id')).toHaveText(idReal, { timeout: 60_000 });
  await expect(other.home.getByTestId('device-status')).toContainText('En línea', { timeout: 30_000 });
  await page.getByRole('button', { name: 'Reintentar ahora' }).tap().catch(() => undefined);
  await expect(page.getByTestId('device-status')).toHaveAttribute('data-state', 'online', { timeout: 60_000 });

  // the phone dials the ID it knows: it is told that the key changed, and the other machine is asked nothing
  await page.getByTestId(`recent-${digits(idReal)}`).tap();
  await expect(page.getByTestId('viewer-ended')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('viewer-ended')).toHaveAttribute('data-outcome', 'identity-changed');
  await expect(root(page)).toHaveAttribute('data-card', 'key-changed');
  await expect(page.getByTestId('viewer-trust-key')).toBeVisible();
  await shot(page, '09-key-changed');
  await page.waitForTimeout(1_500);
  expect(windowsOfRole(other, 'accept')).toHaveLength(0);
  expect(windowsOfRole(other, 'indicator')).toHaveLength(0);
  expect(windowsOfRole(other, 'host')).toHaveLength(0);
  // "Cancelar": back at Home, and the pin is still the old key (dialling again blocks again)
  await page.getByTestId('viewer-close').tap();
  await expect(page.getByTestId('home')).toBeVisible();
  await page.getByTestId(`recent-${digits(idReal)}`).tap();
  await expect(page.getByTestId('viewer-ended')).toHaveAttribute('data-outcome', 'identity-changed', { timeout: 20_000 });

  // only an explicit decision replaces the pin; then the normal request reaches the other machine
  await page.getByTestId('viewer-trust-key').tap();
  await phase(page, 'awaiting-auth');
  const dialog = await waitForWindow(other, 'accept');
  await expect(dialog.getByTestId('accept-dialog')).toBeVisible();
  await expect(page.getByTestId('viewer-sas')).toHaveText((await dialog.getByTestId('sas').innerText()).trim());
  await page.getByRole('button', { name: 'Cancelar' }).first().tap();
  await expect(page.getByTestId('viewer-ended')).toBeVisible();
});
