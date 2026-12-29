// Media changes inside one live session: quality presets (observed as the size of the frames the
// viewer decodes), the codec the viewer prefers, connection statistics, and the host's screen changing
// its resolution (the host captures again and replaces the track; nothing is renegotiated).
import { execFileSync } from 'node:child_process';
import { test, expect } from './fixtures.ts';
import { expectSessionAlive, startSessionPair, windowsOfRole } from './helpers/index.ts';

const video = '[data-testid="viewer-video"]';

test('quality presets, codec preference, statistics and a resolution change keep the session', async ({ stage }, testInfo) => {
  test.setTimeout(240_000);
  const pair = await startSessionPair(stage, testInfo, {
    hostScreen: { width: 1600, height: 1000 },
    viewerScreen: { width: 1600, height: 1000 },
    viewerConfig: { viewer: { codec: 'vp8' } },
  });
  const { viewerPage, displayA, code } = pair;
  const root = viewerPage.getByTestId('viewer-root');
  const frameSize = () => viewerPage.locator(video).evaluate((element) => `${(element as HTMLVideoElement).videoWidth}x${(element as HTMLVideoElement).videoHeight}`);
  const pickQuality = async (label: string) => {
    await viewerPage.getByTestId('viewer-tb-quality').click();
    await viewerPage.getByRole('menuitemradio', { name: label }).click();
  };
  const info = async (): Promise<string> => {
    await viewerPage.getByTestId('viewer-tb-lock').click();
    const text = await viewerPage.getByTestId('viewer-info').innerText();
    await viewerPage.keyboard.press('Escape');
    await expect(viewerPage.getByTestId('viewer-info')).toHaveCount(0);
    return text;
  };

  // full resolution to start with
  await expect.poll(frameSize, { timeout: 15_000 }).toBe('1600x1000');

  // statistics: a direct route, the codec the viewer asked for, the real frame size
  await expect.poll(info, { timeout: 15_000, message: pair.dump() }).toMatch(/Directa \(P2P\)[\s\S]*1600 × 1000 · \d+ fps · VP8/);
  expect((await info()).replace(/\s/g, '')).toContain(code.replace(' ', ''));

  // "Ahorro de datos": frames wider than 1280 px are sent at half size
  await pickQuality('Ahorro de datos');
  await expect.poll(frameSize, { timeout: 20_000, message: pair.dump() }).toBe('800x500');
  await expect(root).toHaveAttribute('data-phase', 'connected');
  // "Nítida": full size again
  await pickQuality('Nítida');
  await expect.poll(frameSize, { timeout: 20_000 }).toBe('1600x1000');
  await pickQuality('Fluida');
  await pickQuality('Automática');
  await expect.poll(frameSize, { timeout: 20_000 }).toBe('1600x1000');
  await expectSessionAlive(pair);

  // the host's screen changes its resolution (as when a monitor is replaced): the viewer gets the new
  // display list and a picture of the new size, in the same session
  // Observation only: count what the host engine page does from here on.
  const [hostPage] = windowsOfRole(pair.a, 'host');
  await hostPage!.evaluate(() => {
    const counts = { capture: 0, replaceTrack: 0, createOffer: 0 };
    (window as unknown as { __counts: typeof counts }).__counts = counts;
    const devices = navigator.mediaDevices;
    const capture = devices.getDisplayMedia.bind(devices);
    devices.getDisplayMedia = (constraints) => (counts.capture++, capture(constraints));
    const replace = RTCRtpSender.prototype.replaceTrack;
    RTCRtpSender.prototype.replaceTrack = function (track) { counts.replaceTrack++; return replace.call(this, track); };
    const offer = RTCPeerConnection.prototype.createOffer;
    RTCPeerConnection.prototype.createOffer = function (this: RTCPeerConnection, ...args: unknown[]) { counts.createOffer++; return (offer as (...a: unknown[]) => Promise<RTCSessionDescriptionInit>).apply(this, args); } as typeof offer;
  });
  const xrandr = (...args: string[]) => execFileSync('xrandr', args, { env: { ...process.env, DISPLAY: displayA.display } });
  xrandr('--newmode', 'small', '0', '1280', '0', '0', '0', '800', '0', '0', '0');
  xrandr('--addmode', 'screen', 'small');
  xrandr('--output', 'screen', '--mode', 'small');
  await expect.poll(frameSize, { timeout: 30_000, message: pair.dump() }).toBe('1280x800');
  // it was a new capture put on the existing sender, without a new offer
  expect(await hostPage!.evaluate(() => (window as unknown as { __counts: unknown }).__counts)).toEqual({ capture: 1, replaceTrack: 1, createOffer: 0 });
  await viewerPage.getByTestId('viewer-tb-monitor').click();
  await expect(viewerPage.getByRole('menuitemradio').first()).toContainText('1280 × 800', { timeout: 10_000 });
  await viewerPage.keyboard.press('Escape');
  await expect(root).toHaveAttribute('data-video', '1', { timeout: 10_000 });
  // saver no longer scales a 1280 px frame
  await pickQuality('Ahorro de datos');
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  expect(await frameSize()).toBe('1280x800');
  await expect.poll(info, { timeout: 15_000 }).toMatch(/1280 × 800 · \d+ fps · VP8/);

  // still the very same session: same security code, connected, no errors
  expect((await info()).replace(/\s/g, '')).toContain(code.replace(' ', ''));
  await expectSessionAlive(pair);
});
