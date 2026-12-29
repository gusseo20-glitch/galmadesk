// Clipboard sync between two real instances (each on its own X server, so each has its own
// clipboard): both directions, long text in several chunks, and nothing at all while the host user
// has the clipboard permission switched off. The clipboards are written and read through Electron's
// clipboard module in each instance's main process, i.e. the real X selection of that display.
import { test, expect } from './fixtures.ts';
import { elementScreenRect, expectSessionAlive, startSessionPair, xdotool, type AppInstance } from './helpers/index.ts';

const copy = (inst: AppInstance, text: string) => inst.app.evaluate(({ clipboard }, value) => clipboard.writeText(value), text);
const paste = (inst: AppInstance) => inst.app.evaluate(({ clipboard }) => clipboard.readText());
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('clipboard: both ways, chunked, and blocked while the permission is off', async ({ stage }, testInfo) => {
  test.setTimeout(180_000);
  const pair = await startSessionPair(stage, testInfo, {
    // what each person had copied before the session
    beforeConnect: async ({ a, b }) => {
      await copy(a, 'antes de la sesión (A)');
      await copy(b, 'antes de la sesión (B)');
    },
  });
  const { a, b, viewerPage, indicator, displayB } = pair;

  // the viewer window is the focused window on B (the viewer only shares its clipboard while it is)
  const video = await elementScreenRect(b, viewerPage, '[data-testid="viewer-video"]');
  await xdotool(displayB.display, 'mousemove', Math.round(video.centerX), Math.round(video.centerY + 150));
  await xdotool(displayB.display, 'click', 1);
  await expect.poll(() => viewerPage.evaluate(() => document.hasFocus())).toBe(true);

  // 1. nothing is exchanged just because a session started
  await pause(2_500);
  expect(await paste(a)).toBe('antes de la sesión (A)');
  expect(await paste(b)).toBe('antes de la sesión (B)');

  // 2. host -> viewer
  await copy(a, 'copiado en A: ñ € 😀');
  await expect.poll(() => paste(b), { timeout: 10_000, message: pair.dump() }).toBe('copiado en A: ñ € 😀');
  // ... and it does not bounce back as a new content
  await pause(1_800);
  expect(await paste(a)).toBe('copiado en A: ñ € 😀');

  // 3. viewer -> host
  await copy(b, 'copiado en B\nsegunda línea');
  await expect.poll(() => paste(a), { timeout: 10_000, message: pair.dump() }).toBe('copiado en B\nsegunda línea');

  // 4. a long text travels in several control messages and arrives identical
  const long = Array.from({ length: 6_000 }, (_, i) => `línea ${i} — ñandú 😀`).join('\n');
  expect(long.length).toBeGreaterThan(5 * 16_384);
  await copy(a, long);
  await expect.poll(async () => (await paste(b)) === long, { timeout: 15_000 }).toBe(true);
  await copy(b, `B:${long}`);
  await expect.poll(async () => (await paste(a)) === `B:${long}`, { timeout: 15_000 }).toBe(true);

  // 5. the host user switches the clipboard permission off: nothing crosses in either direction
  const toggle = indicator.locator('[data-perm="clipboard"]');
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(viewerPage.getByTestId('viewer-tb-clipboard')).toHaveAttribute('aria-disabled', 'true', { timeout: 10_000 });
  await copy(a, 'secreto de A');
  await copy(b, 'secreto de B');
  await pause(3_000);
  expect(await paste(b)).toBe('secreto de B');
  expect(await paste(a)).toBe('secreto de A');

  // 6. granted again: what was copied meanwhile stays private, new contents are shared again
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(viewerPage.getByTestId('viewer-tb-clipboard')).not.toHaveAttribute('aria-disabled', 'true', { timeout: 10_000 });
  await pause(2_000);
  expect(await paste(b)).toBe('secreto de B');
  expect(await paste(a)).toBe('secreto de A');
  await copy(a, 'otra vez compartido');
  await expect.poll(() => paste(b), { timeout: 10_000 }).toBe('otra vez compartido');

  // 7. the viewer pauses sync with its toolbar button: nothing is applied or sent on its side
  await viewerPage.getByTestId('viewer-tb-clipboard').click();
  await expect(viewerPage.getByTestId('viewer-tb-clipboard')).toHaveAttribute('aria-pressed', 'false');
  await copy(a, 'B no quiere esto');
  await pause(2_500);
  expect(await paste(b)).toBe('otra vez compartido');

  await expectSessionAlive(pair);
});
