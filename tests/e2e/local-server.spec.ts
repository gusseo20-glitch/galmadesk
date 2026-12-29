// LAN mode end to end: instance A turns on the embedded signaling server from the real Home screen,
// instance B is pointed at A's LAN address through the real "URL de mi servidor" dialog, then B
// connects to A (with A's consent) and sees A's screen. No external signaling server exists here.
import net from 'node:net';
import os from 'node:os';
import type { Page } from '@playwright/test';
import { test, expect } from './fixtures.ts';
import { waitForNoWindow, waitForWindow, windowsOfRole, type AppInstance } from './helpers/index.ts';

/** A TCP port that is free right now (the default 42562 may be in use by another run on this machine). */
async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '0.0.0.0', resolve));
  const port = (probe.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

async function openNetworkSettings(home: Page): Promise<void> {
  await home.getByTestId('open-settings').click();
  await home.locator('[data-nav="network"]').click();
  await expect(home.locator('[data-section="network"]')).toBeVisible();
}

async function backHome(home: Page): Promise<void> {
  await home.getByRole('button', { name: 'Volver a Inicio' }).click();
  await expect(home.getByTestId('device-status')).toBeVisible();
}

test('LAN mode: A enables the embedded server at Home, B dials A\'s LAN address, B connects to A', async ({ stage }) => {
  test.setTimeout(150_000);
  const port = await freePort();
  const [displayA, displayB] = await Promise.all([stage.display('a'), stage.display('b', { width: 1600, height: 1000 })]);
  // No server is configured anywhere: no GALMADESK_SERVER_URL, fresh profiles.
  const env = { GALMADESK_LANG: 'es', GALMADESK_SERVER_URL: '' };
  const [a, b] = await Promise.all([
    stage.launch({ display: displayA.display, label: 'a', env }),
    stage.launch({ display: displayB.display, label: 'b', env }),
  ]);
  const dump = (): string => [...a.logs.map((line) => `a| ${line}`), ...b.logs.map((line) => `b| ${line}`)].filter((line) => line.includes('[galmadesk]')).join('\n');
  const withLogs = async <T>(what: string, promise: Promise<T>): Promise<T> => promise.catch((error: Error) => {
    error.message = `${what}: ${error.message}\n${dump()}`;
    throw error;
  });

  // 1. both start unconfigured and offer the two choices
  for (const inst of [a, b]) {
    await expect(inst.home.getByTestId('device-status')).toContainText('Sin configurar');
    await expect(inst.home.getByTestId('setup-local')).toBeVisible();
    await expect(inst.home.getByTestId('setup-remote')).toBeVisible();
  }

  // 2. A picks a port in Ajustes › Red (the server stays off), then turns the server on at Home
  await openNetworkSettings(a.home);
  await a.home.getByTestId('local-port').fill(String(port));
  await a.home.getByTestId('local-port').press('Enter');
  await expect(a.home.getByRole('switch', { name: 'Activar el servidor en este equipo' })).toHaveAttribute('aria-checked', 'false');
  await backHome(a.home);
  await a.home.getByTestId('setup-local').click();
  await withLogs('A online', expect(a.home.getByTestId('my-id')).toHaveText(/^\d{3} \d{3} \d{3}$/, { timeout: 20_000 }));
  await expect(a.home.getByTestId('device-status')).toContainText('En línea');
  const idA = (await a.home.getByTestId('my-id').innerText()).trim();

  // the status the UI got: running on that port, with the LAN addresses of this machine
  const lan = Object.values(os.networkInterfaces()).flatMap((list) => list ?? []).filter((entry) => !entry.internal && entry.family === 'IPv4').map((entry) => `ws://${entry.address}:${port}/ws`);
  const init = await a.home.evaluate(() => (window as any).galma.invoke('main:getInit'));
  expect(init.localServer).toEqual({ state: 'running', port, urls: lan, error: null });
  expect(init.device.server).toMatchObject({ state: 'online', url: `ws://127.0.0.1:${port}/ws`, source: 'local-server', name: `127.0.0.1:${port}` });
  expect(init.config.network).toMatchObject({ serverUrl: '', localServer: { enabled: true, port } });

  // Ajustes › Red shows the address other devices must type
  await openNetworkSettings(a.home);
  await expect(a.home.getByRole('switch', { name: 'Activar el servidor en este equipo' })).toHaveAttribute('aria-checked', 'true');
  // A machine without a network card has no LAN address: the other instance then dials the loopback.
  const urlForB = lan[0] ?? `ws://127.0.0.1:${port}/ws`;
  if (lan[0]) await expect(a.home.locator('.mono.selectable', { hasText: lan[0] })).toBeVisible();
  await backHome(a.home);

  // 3. B types that address in the dialog of "Usar otro servidor"
  await b.home.getByTestId('setup-remote').click();
  await b.home.getByTestId('server-url-input').fill(urlForB);
  await b.home.getByTestId('server-url-save').click();
  await withLogs('B online', expect(b.home.getByTestId('my-id')).toHaveText(/^\d{3} \d{3} \d{3}$/, { timeout: 20_000 }));
  await expect(b.home.getByTestId('device-status')).toContainText('En línea');
  const idB = (await b.home.getByTestId('my-id').innerText()).trim();
  expect(idB).not.toBe(idA);
  expect(windowsOfRole(a, 'accept')).toHaveLength(0);

  // 4. B connects to A through A's embedded server; A accepts; B sees A's screen
  await b.home.getByTestId('remote-id').fill(idA);
  await b.home.getByTestId('connect').click();
  const viewerPage = await waitForWindow(b, 'viewer');
  await withLogs('awaiting', expect(viewerPage.getByTestId('viewer-root')).toHaveAttribute('data-phase', 'awaiting-auth', { timeout: 15_000 }));
  const dialog = await waitForWindow(a, 'accept');
  await expect(dialog.getByTestId('accept-dialog')).toBeVisible();
  const code = (await dialog.getByTestId('sas').innerText()).trim();
  expect(code).toMatch(/^\d{3} \d{3}$/);
  await expect(viewerPage.getByTestId('viewer-sas')).toHaveText(code);
  await expect(dialog.getByTestId('accept')).not.toHaveAttribute('aria-disabled', 'true', { timeout: 5_000 });
  await dialog.getByTestId('accept').click();
  await waitForWindow(a, 'indicator');
  await withLogs('connected', expect(viewerPage.getByTestId('viewer-root')).toHaveAttribute('data-phase', 'connected', { timeout: 40_000 }));
  // real frames of A's screen (1280x800) are decoded in B's window
  await withLogs('video', expect.poll(() => viewerPage.evaluate(() => {
    const video = document.querySelector('video');
    return video ? `${video.videoWidth}x${video.videoHeight}` : 'none';
  }), { timeout: 20_000 }).toBe('1280x800'));

  // 5. a second server on the same port cannot start: the error is shown (B keeps using A's server)
  await openNetworkSettings(b.home);
  await b.home.getByTestId('local-port').fill(String(port));
  await b.home.getByTestId('local-port').press('Enter');
  await b.home.getByRole('switch', { name: 'Activar el servidor en este equipo' }).click();
  await expect(b.home.getByTestId('local-error')).toContainText(`El puerto ${port} ya está en uso`);
  await b.home.getByRole('switch', { name: 'Activar el servidor en este equipo' }).click();
  await expect(b.home.getByTestId('local-error')).toHaveCount(0);
  await expect(viewerPage.getByTestId('viewer-root')).toHaveAttribute('data-phase', 'connected');

  // 6. A switches its server off: the session's signaling is gone for both, and A is unconfigured again
  await a.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('/index.html'))!.show());
  await openNetworkSettings(a.home);
  await a.home.getByRole('switch', { name: 'Activar el servidor en este equipo' }).click();
  await backHome(a.home);
  await expect(a.home.getByTestId('device-status')).toContainText('Sin configurar', { timeout: 15_000 });
  await expect(a.home.getByTestId('setup-local')).toBeVisible();
  await backHome(b.home);
  await expect(b.home.getByTestId('device-status')).not.toContainText('En línea', { timeout: 20_000 });
  // nothing is listening on the port any more
  await expect.poll(() => new Promise<string>((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.once('connect', () => { socket.destroy(); resolve('open'); });
    socket.once('error', () => resolve('closed'));
  })).toBe('closed');

  for (const inst of [a, b] as AppInstance[]) expect(inst.proc.exitCode).toBeNull();
  // B ends what is left of the session so that both instances close cleanly
  await b.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((w) => w.webContents.getURL().endsWith('/session.html')).forEach((w) => w.close()));
  await waitForNoWindow(b, 'viewer', 15_000);
  const errors = [...a.logs, ...b.logs].filter((line) => /renderer-error|renderer-crash|fatal/.test(line));
  expect(errors).toEqual([]);
});
