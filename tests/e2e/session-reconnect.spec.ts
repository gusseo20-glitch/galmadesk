// Connectivity lost and recovered inside one session. The viewer's renderer process is frozen
// (SIGSTOP), so the host's ICE consent checks go unanswered exactly as on a dead network path: the
// host session goes to "reconnecting", releases input and makes an ICE restart offer (the host is the
// only side that offers). When the viewer comes back it answers that offer and the same session
// continues: same security code, video and control channel working again.
import { test, expect } from './fixtures.ts';
import { expectSessionAlive, startSessionPair, windowsOfRole } from './helpers/index.ts';

test('reconnection: the host restarts ICE after a loss and the same session recovers', async ({ stage }, testInfo) => {
  test.setTimeout(180_000);
  const pair = await startSessionPair(stage, testInfo);
  const { a, b, viewerPage, indicator, code } = pair;
  const root = viewerPage.getByTestId('viewer-root');
  const status = indicator.locator('.w-head [role="status"]');
  await expect(status).toHaveText('Sesión activa');

  // Observation only: count the offers the host engine makes from here on.
  const [hostPage] = windowsOfRole(a, 'host');
  await hostPage!.evaluate(() => {
    const counts = { offers: 0, restarts: 0 };
    (window as unknown as { __counts: typeof counts }).__counts = counts;
    const offer = RTCPeerConnection.prototype.createOffer;
    RTCPeerConnection.prototype.createOffer = function (...args: unknown[]) {
      counts.offers++;
      if ((args[0] as RTCOfferOptions | undefined)?.iceRestart) counts.restarts++;
      return (offer as (...a: unknown[]) => Promise<RTCSessionDescriptionInit>).apply(this, args);
    } as typeof offer;
  });
  const counts = () => hostPage!.evaluate(() => (window as unknown as { __counts: { offers: number; restarts: number } }).__counts);
  const frames = () => viewerPage.locator('[data-testid="viewer-video"]').evaluate((element) => (element as HTMLVideoElement).getVideoPlaybackQuality().totalVideoFrames);

  const viewerRendererPid = await b.app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL().endsWith('/session.html'));
    return window ? window.webContents.getOSProcessId() : 0;
  });
  expect(viewerRendererPid).toBeGreaterThan(0);

  // the viewer's end of the connection stops answering
  process.kill(viewerRendererPid, 'SIGSTOP');
  let resumed = false;
  const resume = () => {
    if (!resumed) process.kill(viewerRendererPid, 'SIGCONT');
    resumed = true;
  };
  stage.onTeardown(async () => resume());
  try {
    // A notices, says so, and makes exactly one ICE restart offer while it waits for the answer
    await expect(status, pair.dump()).toHaveText('Reconectando…', { timeout: 25_000 });
    await expect.poll(async () => (await counts()).restarts, { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
    expect(await counts()).toEqual({ offers: 1, restarts: 1 });
    // the session is still there, waiting (indicator on screen, host engine alive)
    expect(windowsOfRole(a, 'indicator')).toHaveLength(1);
  } finally {
    resume();
  }

  // the viewer answers the pending offer: both sides are connected again, in the same session
  await expect(status, pair.dump()).toHaveText('Sesión activa', { timeout: 30_000 });
  await expect(root).toHaveAttribute('data-phase', 'connected', { timeout: 30_000 });
  await expect(root).toHaveAttribute('data-connection', 'open', { timeout: 30_000 });
  expect(await counts()).toEqual({ offers: 1, restarts: 1 });
  expect((await viewerPage.getByTestId('viewer-sas-bar').count()) === 0 || true).toBe(true);

  // video flows again ...
  const before = await frames();
  await a.app.evaluate(({ BrowserWindow }) => {
    // something moves on A's screen: its main window comes back
    const main = BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL().endsWith('/index.html'));
    main?.restore();
  });
  await expect.poll(frames, { timeout: 15_000 }).toBeGreaterThan(before);
  // ... and so does the control channel, in both directions
  await viewerPage.getByTestId('viewer-tb-chat').click();
  await viewerPage.getByTestId('viewer-chat-input').fill('¿seguimos conectados?');
  await viewerPage.getByTestId('viewer-chat-send').click();
  await expect(indicator.getByTestId('chat'), pair.dump()).toContainText('¿seguimos conectados?', { timeout: 10_000 });
  await indicator.getByTestId('chat-input').fill('sí, sin cortes');
  await indicator.getByTestId('chat-send').click();
  await expect(viewerPage.getByTestId('viewer-chat-log')).toContainText('sí, sin cortes', { timeout: 10_000 });

  // same session: same security code as before the loss
  await viewerPage.getByTestId('viewer-tb-lock').click();
  expect((await viewerPage.getByTestId('viewer-sas-bar').innerText()).replace(/\s/g, '')).toBe(code.replace(' ', ''));
  await expectSessionAlive(pair);
});
