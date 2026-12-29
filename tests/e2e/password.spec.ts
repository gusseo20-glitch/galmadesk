// Unattended access end to end: two real instances and a real signaling server. The person at A sets
// a password in Ajustes › Seguridad; the person at B connects with it and nobody touches A. Nothing
// is bypassed: the password travels only as an SRP exchange between the two main processes, the
// session indicator appears on A exactly as after "Aceptar", and wrong passwords are counted by A.
import type { Page } from '@playwright/test';
import { test, expect } from './fixtures.ts';
import { startSignalingServer, waitForNoWindow, waitForWindow, windowsOfRole, type AppInstance } from './helpers/index.ts';

const PASSWORD = 'tres tristes tigres';
const NEW_PASSWORD = 'comen trigo en un trigal';

const phase = (page: Page, value: string, timeout = 20_000): Promise<void> => expect(page.getByTestId('viewer-root')).toHaveAttribute('data-phase', value, { timeout });

/** The person at B types a password in the viewer window. */
async function typePassword(viewer: Page, password: string, remember = false): Promise<void> {
  const input = viewer.getByTestId('viewer-password-input');
  await expect(input).toBeEnabled({ timeout: 15_000 });
  await input.fill(password);
  if (remember) await viewer.getByTestId('viewer-password-remember').check();
  await viewer.getByTestId('viewer-password-submit').click();
}

async function connectFromHome(b: AppInstance, id: string): Promise<Page> {
  await b.home.getByTestId('remote-id').fill(id);
  await b.home.getByTestId('connect').click();
  return waitForWindow(b, 'viewer');
}

test('unattended access: set a password in Settings, connect with it, wrong password, lockout', async ({ stage }) => {
  test.setTimeout(240_000);
  const server = await startSignalingServer();
  stage.onTeardown(() => server.close());
  const [displayA, displayB] = await Promise.all([stage.display('a', { width: 1280, height: 800 }), stage.display('b', { width: 1600, height: 1000 })]);
  const env = { GALMADESK_SERVER_URL: server.url, GALMADESK_LANG: 'es' };
  const [a, b] = await Promise.all([
    stage.launch({ display: displayA.display, label: 'a', env }),
    stage.launch({ display: displayB.display, label: 'b', env }),
  ]);
  const dump = (): string => [...a.logs.map((line) => `a| ${line}`), ...b.logs.map((line) => `b| ${line}`)].filter((line) => line.includes('[galmadesk]')).join('\n');
  const withLogs = async <T>(what: string, promise: Promise<T>): Promise<T> => promise.catch((error: Error) => {
    error.message = `${what}: ${error.message}\n${dump()}`;
    throw error;
  });
  for (const inst of [a, b]) await expect(inst.home.getByTestId('device-status')).toContainText('En línea', { timeout: 20_000 });
  const idA = (await a.home.getByTestId('my-id').innerText()).trim();

  // 1. A: Ajustes › Seguridad. Switching password access on asks for a password first.
  await a.home.getByTestId('open-settings').click();
  await a.home.locator('[data-nav="security"]').click();
  const allow = a.home.getByRole('switch', { name: 'Permitir acceso con contraseña' });
  await expect(allow).toHaveAttribute('aria-checked', 'false');
  await allow.click();
  // too short: refused, nothing is stored
  await a.home.getByTestId('password-new').fill('corta');
  await a.home.getByTestId('password-repeat').fill('corta');
  await a.home.getByTestId('password-save').click({ force: true });
  await expect(allow).toHaveAttribute('aria-checked', 'false');
  await a.home.getByTestId('password-new').fill(PASSWORD);
  await a.home.getByTestId('password-repeat').fill(PASSWORD);
  await a.home.getByTestId('password-save').click();
  await expect(allow).toHaveAttribute('aria-checked', 'true', { timeout: 15_000 });
  await expect(a.home.getByTestId('password-change')).toBeVisible();

  // 2. B connects. A shows its request dialog (B asked for it), but nobody at A does anything.
  const viewer1 = await connectFromHome(b, idA);
  await phase(viewer1, 'awaiting-auth');
  const dialog = await waitForWindow(a, 'accept');
  await expect(dialog.getByTestId('accept-dialog')).toBeVisible();
  expect(windowsOfRole(a, 'indicator')).toHaveLength(0);
  expect(windowsOfRole(a, 'host')).toHaveLength(0);
  await viewer1.getByTestId('viewer-use-password').click();
  await expect(viewer1.getByTestId('viewer-password')).toBeVisible();

  // 2a. a wrong password: an error, no session, nothing captured on A
  await typePassword(viewer1, 'no es esta la clave');
  await withLogs('wrong password', expect(viewer1.getByTestId('viewer-password')).toHaveAttribute('data-status', 'wrong', { timeout: 20_000 }));
  await expect(viewer1.getByTestId('viewer-password-error')).toContainText('Contraseña incorrecta. Te quedan 2 intentos.');
  expect(windowsOfRole(a, 'indicator')).toHaveLength(0);
  expect(windowsOfRole(a, 'host')).toHaveLength(0);

  // 2b. the right one (and "remember"): the session starts, A's dialog goes away by itself, the
  // indicator is on A's screen
  await typePassword(viewer1, PASSWORD, true);
  const indicator = await waitForWindow(a, 'indicator');
  await expect(indicator.getByTestId('indicator')).toBeVisible();
  await withLogs('connected with the password', phase(viewer1, 'connected', 40_000));
  await waitForNoWindow(a, 'accept');
  await expect(viewer1.getByTestId('viewer-root')).toHaveAttribute('data-video', '1', { timeout: 20_000 });
  await viewer1.getByTestId('viewer-end').click();
  await expect(viewer1.getByTestId('viewer-ended')).toBeVisible();
  await waitForNoWindow(a, 'indicator');
  await waitForNoWindow(a, 'host');
  await viewer1.getByTestId('viewer-close').click().catch(() => undefined);
  await waitForNoWindow(b, 'viewer');
  // B's Home now lists A among the recent devices
  await expect(b.home.getByTestId('recent-row')).toHaveCount(1);
  await expect(b.home.getByTestId('recent-row')).toContainText(idA);

  // 3. B connects again: the remembered password is used, A never shows a dialog, nobody accepts,
  // and the indicator is there all the same.
  const viewer2 = await connectFromHome(b, idA);
  const indicator2 = await waitForWindow(a, 'indicator');
  await expect(indicator2.getByTestId('indicator')).toBeVisible();
  await withLogs('connected with the remembered password', phase(viewer2, 'connected', 40_000));
  expect(windowsOfRole(a, 'accept')).toHaveLength(0);
  // this time the person at A ends it, from the indicator
  await indicator2.getByTestId('disconnect').click();
  await expect(viewer2.getByTestId('viewer-ended')).toBeVisible({ timeout: 15_000 });
  await waitForNoWindow(a, 'indicator');
  await waitForNoWindow(a, 'host');
  await viewer2.getByTestId('viewer-close').click().catch(() => undefined);
  await waitForNoWindow(b, 'viewer');

  // 4. A changes the password. B's remembered one no longer works: B is asked, and after the limit
  // (three failures in a row from B's key) A refuses further attempts for a while.
  await a.home.getByTestId('password-change').click();
  await a.home.getByTestId('password-new').fill(NEW_PASSWORD);
  await a.home.getByTestId('password-repeat').fill(NEW_PASSWORD);
  await a.home.getByTestId('password-save').click();
  await expect(a.home.getByTestId('password-new')).toHaveCount(0, { timeout: 15_000 });

  const viewer3 = await connectFromHome(b, idA);
  const card = viewer3.getByTestId('viewer-password');
  await withLogs('the remembered password is refused', expect(card).toHaveAttribute('data-status', 'wrong', { timeout: 30_000 }));
  await expect(viewer3.getByTestId('viewer-password-error')).toBeVisible();
  expect(windowsOfRole(a, 'accept')).toHaveLength(0);
  await typePassword(viewer3, PASSWORD);
  await expect(viewer3.getByTestId('viewer-password-error')).toContainText('Te queda 1 intento', { timeout: 20_000 });
  await typePassword(viewer3, 'tampoco es esta otra');
  await withLogs('lockout', expect(card).toHaveAttribute('data-status', 'locked', { timeout: 20_000 }));
  await expect(viewer3.getByTestId('viewer-password-error')).toContainText('Demasiados intentos');
  await expect(viewer3.getByTestId('viewer-password-submit')).toHaveAttribute('aria-disabled', 'true');
  // locked means locked: nothing of A was shown or captured, and A logged the failures
  expect(windowsOfRole(a, 'indicator')).toHaveLength(0);
  expect(windowsOfRole(a, 'host')).toHaveLength(0);
  expect(a.logs.filter((line) => line.includes('unattended access: wrong password')).length).toBe(4);
  // every unattended login was announced on A (notifications are only logged under E2E)
  expect(a.logs.filter((line) => line.includes('unattended-login')).length).toBe(2);
});
