// Closing the main window (ARCHITECTURE.md 6.5): with a tray it is hidden and the app keeps running
// (a second start brings it back); without a tray, or with "Al cerrar: salir", the app quits.
// A tray icon cannot be clicked under Xvfb (there is no panel), so the menu itself is covered by the
// unit tests of src/main/tray; here the tray exists because the instance gets a private session bus.
import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { test, expect } from './fixtures.ts';
import { DEFAULT_MAIN, REPO_ROOT, findWindowsByPid, type AppInstance } from './helpers/index.ts';

const electronBinary = createRequire(import.meta.url)('electron') as unknown as string;

/** A private D-Bus session bus (what a desktop session provides); stopped by pid at teardown. */
async function startSessionBus(): Promise<{ address: string; stop(): Promise<void> }> {
  const proc: ChildProcess = spawn('dbus-daemon', ['--session', '--nofork', '--print-address=1'], { stdio: ['ignore', 'pipe', 'ignore'] });
  const address = await new Promise<string>((resolve, reject) => {
    let out = '';
    proc.stdout!.on('data', (chunk: Buffer) => {
      out += chunk.toString();
      if (out.includes('\n')) resolve(out.split('\n')[0]!.trim());
    });
    proc.once('error', reject);
    proc.once('exit', (code) => reject(new Error(`dbus-daemon exited (${code})`)));
    setTimeout(() => reject(new Error('dbus-daemon printed no address')), 5_000);
  });
  return {
    address,
    stop: () => new Promise<void>((resolve) => {
      if (proc.exitCode !== null) return resolve();
      proc.once('exit', () => resolve());
      proc.kill('SIGTERM');
    }),
  };
}

const closeMainWindow = (inst: AppInstance): Promise<void> =>
  inst.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('/index.html'))!.close());
const mainVisible = (inst: AppInstance): Promise<boolean> =>
  inst.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('/index.html'))?.isVisible() ?? false);
const exited = (inst: AppInstance): Promise<number | null> => new Promise((resolve) => {
  if (inst.proc.exitCode !== null) return resolve(inst.proc.exitCode);
  inst.proc.once('exit', (code) => resolve(code));
});

test('with a tray, closing the main window hides it; a second start shows it; "salir" quits', async ({ stage }) => {
  const bus = await startSessionBus();
  stage.onTeardown(() => bus.stop());
  const display = await stage.display('solo');
  const env = { GALMADESK_LANG: 'es', GALMADESK_SERVER_URL: '', DBUS_SESSION_BUS_ADDRESS: bus.address };
  const inst = await stage.launch({ display: display.display, label: 'solo', env });
  await expect(inst.home.getByTestId('device-status')).toBeVisible();
  expect((await inst.home.evaluate(() => (window as any).galma.invoke('main:getInit'))).config.general.onClose).toBe('tray');

  // close -> hidden, still running, the "sigue abierto" notification is raised once (logged under E2E)
  await closeMainWindow(inst);
  await expect.poll(() => mainVisible(inst)).toBe(false);
  await expect.poll(async () => (await findWindowsByPid(display.display, inst.pid)).filter((w) => w.mapState === 'IsViewable').length).toBe(0);
  expect(inst.proc.exitCode).toBeNull();
  await expect.poll(() => inst.logs.filter((line) => line.includes('"msg":"notification"') && line.includes('"kind":"minimized"')).length).toBe(1);

  // a second start of the same profile exits at once and brings the window of the first one back
  const second = spawn(electronBinary, [DEFAULT_MAIN, '--no-sandbox', `--user-data-dir=${inst.userDataDir}`], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env, DISPLAY: display.display, GALMADESK_E2E: '1', GALMADESK_USER_DATA: inst.userDataDir, NODE_OPTIONS: '' },
    stdio: 'ignore',
  });
  stage.onTeardown(async () => { if (second.exitCode === null) second.kill('SIGKILL'); });
  const secondExit = await new Promise<number | null>((resolve) => second.once('exit', (code) => resolve(code)));
  expect(secondExit).toBe(0);
  await expect.poll(() => mainVisible(inst)).toBe(true);
  await expect(inst.home.getByTestId('device-status')).toBeVisible();

  // closing again hides again, without a second notification
  await closeMainWindow(inst);
  await expect.poll(() => mainVisible(inst)).toBe(false);
  expect(inst.logs.filter((line) => line.includes('"kind":"minimized"')).length).toBe(1);
  await inst.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.showInactive());

  // Ajustes › General › Al cerrar la ventana: salir
  await inst.home.getByTestId('open-settings').click();
  await inst.home.getByLabel('Al cerrar la ventana').selectOption('quit');
  await expect.poll(async () => (await inst.home.evaluate(() => (window as any).galma.invoke('main:getInit'))).config.general.onClose).toBe('quit');
  const done = exited(inst);
  await closeMainWindow(inst).catch(() => undefined);
  expect(await done).toBe(0);
});

test('without a tray the main window is never hidden: closing it quits', async ({ stage }) => {
  const display = await stage.display('solo');
  // no session bus: a status-notifier icon cannot exist
  const inst = await stage.launch({ display: display.display, label: 'solo', env: { GALMADESK_LANG: 'es', GALMADESK_SERVER_URL: '', DBUS_SESSION_BUS_ADDRESS: '', XDG_RUNTIME_DIR: '' } });
  await expect(inst.home.getByTestId('device-status')).toBeVisible();
  expect((await inst.home.evaluate(() => (window as any).galma.invoke('main:getInit'))).config.general.onClose).toBe('tray');
  const done = exited(inst);
  await closeMainWindow(inst).catch(() => undefined);
  expect(await done).toBe(0);
});
