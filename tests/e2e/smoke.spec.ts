// Baseline smoke test of the built app (`npm run build` first; `npm run test:e2e` does it).
// It doubles as the usage example of the harness: one `stage` per test owns the X displays, the window
// managers and the app instances, and tears everything down (apps first, then displays).
import { test, expect } from './fixtures.ts';
import { displayDimensions, findWindowsByPid } from './helpers/index.ts';
import { t } from '@shared/i18n';

test.describe('smoke', () => {
  test('one instance starts on its own display and shows the main window', async ({ stage }) => {
    const display = await stage.display('solo'); // Xvfb 1280x800x24 + openbox
    const inst = await stage.launch({ display: display.display, label: 'solo' });

    // the main window renders Home: the card of this device and the field for the id to connect to
    await expect(inst.home.getByTestId('device-status')).toBeVisible();
    await expect(inst.home.getByTestId('remote-id')).toBeVisible();
    await expect(inst.home.getByTestId('connect')).toHaveText(t(await inst.home.evaluate(() => document.documentElement.lang as 'es' | 'en'), 'common.connect'));
    await expect(inst.home).toHaveTitle('GalmaDesk');
    expect(inst.home.url()).toBe('app://galmadesk/index.html');

    // preload bridge + IPC round trip (sandboxed renderer -> main -> renderer)
    const renderer = await inst.home.evaluate(async () => ({
      origin: location.origin,
      secure: isSecureContext,
      bridge: Object.keys((window as any).galma).sort(),
      hasNode: typeof (window as any).require !== 'undefined' || typeof (window as any).process !== 'undefined',
      info: await (window as any).galma.invoke('app:getInfo'),
      forbidden: await (window as any).galma.invoke('nope:channel').then(() => 'resolved', (e: Error) => e.message),
      spriteSymbols: document.querySelectorAll('#gd-icon-sprite symbol').length > 0,
      brandColor: getComputedStyle(document.documentElement).getPropertyValue('--gd-brand').trim() !== '',
    }));
    expect(renderer).toMatchObject({
      origin: 'app://galmadesk',
      secure: true,
      bridge: ['getPathForFile', 'invoke', 'on', 'send'],
      hasNode: false,
      info: {
        name: 'GalmaDesk',
        role: 'main',
        version: expect.stringMatching(/^\d+\.\d+\.\d+/),
        platform: 'linux',
        arch: process.arch,
        isPackaged: false,
        e2e: true,
        appearance: { language: expect.stringMatching(/^(es|en)$/), theme: expect.stringMatching(/^(light|dark)$/) },
        versions: { electron: expect.stringMatching(/^45\./), chrome: expect.stringMatching(/^156\./) },
      },
      spriteSymbols: true,
      brandColor: true,
    });
    expect(renderer.forbidden).toMatch(/not allowed/);
    // language 'system' = Spanish unless the OS locale is English
    const locale = await inst.app.evaluate(({ app }) => app.getLocale());
    expect(renderer.info.appearance.language).toBe(locale.toLowerCase().startsWith('en') ? 'en' : 'es');

    // the typed bridge end to end: allow-lists in the preload, role + schema checks in main, events back
    const bridge = await inst.home.evaluate(async () => {
      const galma = (window as any).galma;
      const message = (fn: () => unknown): Promise<string> =>
        Promise.resolve().then(fn).then(() => 'ok', (e: Error) => e.message);
      const received: unknown[] = [];
      const off = galma.on('app:appearance', (appearance: unknown) => received.push(appearance));
      return {
        // main validates the argument list of every call with the channel's schema
        extraArgument: await message(() => galma.invoke('app:getInfo', { unexpected: true })),
        // channels outside the shared maps never leave the renderer
        sendForbidden: await message(() => galma.send('nope:channel', 1)),
        onForbidden: await message(() => galma.on('nope:channel', () => {})),
        // an invoke channel cannot be used as a one-way channel, nor the other way round
        sendOnInvokeChannel: await message(() => galma.send('app:getInfo')),
        invokeOnSendChannel: await message(() => galma.invoke('host:input', [{ t: 'r' }])),
        // a File that does not come from disk has no path
        pathOfMemoryFile: galma.getPathForFile(new File(['x'], 'memory.txt')),
        frozen: Object.isFrozen(galma) || typeof Object.getOwnPropertyDescriptor(window, 'galma')?.set === 'undefined',
        subscribed: typeof off === 'function',
        received,
      };
    });
    expect(bridge.extraArgument).toMatch(/invalid arguments/);
    expect(bridge.sendForbidden).toMatch(/not allowed/);
    expect(bridge.onForbidden).toMatch(/not allowed/);
    expect(bridge.sendOnInvokeChannel).toMatch(/not allowed/);
    expect(bridge.invokeOnSendChannel).toMatch(/not allowed/);
    expect(bridge).toMatchObject({ pathOfMemoryFile: '', frozen: true, subscribed: true, received: [] });

    // main -> renderer: an event on a mapped channel reaches galma.on listeners; unmapped channels do not exist
    await inst.home.evaluate(() => {
      const galma = (window as any).galma;
      (window as any).__events = [];
      (window as any).__off = galma.on('app:appearance', (appearance: unknown) => (window as any).__events.push(appearance));
    });
    await inst.app.evaluate(({ BrowserWindow }) => {
      const contents = BrowserWindow.getAllWindows()[0]!.webContents;
      contents.send('app:appearance', { language: 'en', theme: 'dark' });
      contents.send('nope:channel', 'ignored');
    });
    await expect.poll(() => inst.home.evaluate(() => (window as any).__events)).toEqual([{ language: 'en', theme: 'dark' }]);
    await inst.home.evaluate(() => (window as any).__off());
    await inst.app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]!.webContents.send('app:appearance', { language: 'es', theme: 'light' });
    });
    // a round trip later the unsubscribed listener still has not been called
    await inst.home.evaluate(() => (window as any).galma.invoke('app:getInfo'));
    expect(await inst.home.evaluate(() => (window as any).__events)).toHaveLength(1);

    // the CSP header is in force: an inline script does not run, and nothing outside the app can be fetched
    const csp = await inst.home.evaluate(async () => {
      const s = document.createElement('script');
      s.textContent = 'window.__inline = 1';
      document.head.appendChild(s);
      const res = await fetch('app://galmadesk/index.html');
      const outside = await fetch('file:///etc/hostname').then(() => 'fetched', () => 'blocked');
      const traversal = await fetch('app://galmadesk/..%2F..%2Fpackage.json').then((r) => r.status, () => -1);
      return { inlineRan: (window as any).__inline === 1, header: res.headers.get('content-security-policy'), outside, traversal };
    });
    expect(csp.inlineRan).toBe(false);
    expect(csp.header).toContain("default-src 'none'");
    expect(csp.header).toContain("script-src 'self'");
    expect(csp.outside).toBe('blocked');
    expect(csp.traversal).toBe(403);

    // main process: own profile, own display, window with the right content size, no app menu
    const main = await inst.app.evaluate(({ app, BrowserWindow, Menu }) => {
      const win = BrowserWindow.getAllWindows()[0]!;
      return {
        name: app.getName(),
        userData: app.getPath('userData'),
        display: process.env.DISPLAY,
        nodeOptions: process.env.NODE_OPTIONS ?? null,
        windows: BrowserWindow.getAllWindows().length,
        contentSize: win.getContentSize(),
        visible: win.isVisible(),
        menu: Menu.getApplicationMenu() === null,
        singleInstance: app.hasSingleInstanceLock(),
      };
    });
    expect(main).toEqual({
      name: 'GalmaDesk',
      userData: inst.userDataDir,
      display: display.display,
      nodeOptions: null,
      windows: 1,
      contentSize: [960, 640],
      visible: true,
      menu: true,
      singleInstance: true,
    });

    // independent check through the X protocol: the process owns one visible window titled GalmaDesk
    expect(await displayDimensions(display.display)).toEqual({ width: 1280, height: 800 });
    await expect.poll(async () => (await findWindowsByPid(display.display, inst.pid)).map((w) => [w.name, w.width, w.height, w.mapState]))
      .toEqual([['GalmaDesk', 960, 640, 'IsViewable']]);
  });

  test('two instances with different profiles run at the same time on different displays', async ({ stage }) => {
    const [d1, d2] = await Promise.all([
      stage.display('host'),
      stage.display('viewer', { width: 1024, height: 768 }),
    ]);
    expect(d1.display).not.toBe(d2.display);

    const [host, viewer] = await Promise.all([
      stage.launch({ display: d1.display, label: 'host' }),
      stage.launch({ display: d2.display, label: 'viewer' }),
    ]);
    expect(host.pid).not.toBe(viewer.pid);
    expect(host.userDataDir).not.toBe(viewer.userDataDir);

    for (const [inst, xvfb] of [[host, d1], [viewer, d2]] as const) {
      await expect(inst.home.getByTestId('remote-id')).toBeVisible();
      const main = await inst.app.evaluate(({ app, screen, BrowserWindow }) => ({
        userData: app.getPath('userData'),
        display: process.env.DISPLAY,
        screen: screen.getPrimaryDisplay().size,
        windows: BrowserWindow.getAllWindows().length,
        singleInstance: app.hasSingleInstanceLock(),
      }));
      expect(main).toEqual({
        userData: inst.userDataDir,
        display: xvfb.display,
        screen: { width: xvfb.width, height: xvfb.height },
        windows: 1,
        singleInstance: true, // the lock is scoped to the profile, so both instances hold one
      });
    }

    // each process has its window on its own display only
    expect((await findWindowsByPid(d1.display, host.pid)).map((w) => w.name)).toEqual(['GalmaDesk']);
    expect(await findWindowsByPid(d2.display, host.pid)).toEqual([]);
    expect((await findWindowsByPid(d2.display, viewer.pid)).map((w) => w.name)).toEqual(['GalmaDesk']);
    expect(await findWindowsByPid(d1.display, viewer.pid)).toEqual([]);

    // closing one instance leaves the other one running and responsive
    await viewer.close();
    expect(await host.home.evaluate(() => (window as any).galma.invoke('app:getInfo'))).toMatchObject({ platform: 'linux', role: 'main' });
    expect(host.proc.exitCode).toBeNull();
  });
});
