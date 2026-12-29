// Input over a live session, observed from an independent browser window on the host's display:
// the host user revoking "control" stops remote input at once (and releases what was held), and the
// text keyboard mode carries characters end to end.
import type { TestInfo } from '@playwright/test';
import { test, expect, type Stage } from './fixtures.ts';
import {
  calibrateContentOrigin,
  elementScreenRect,
  expectSessionAlive,
  remotePointOnViewerScreen,
  startSessionPair,
  xdotool,
  type SessionPairOptions,
} from './helpers/index.ts';

const HOST_SCREEN = { width: 1280, height: 800 };
const SINK = { x: 30, y: 30, width: 820, height: 560 };
const video = '[data-testid="viewer-video"]';
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A live session plus the observer window on A, and the places of its button and text field on B's screen. */
async function sessionWithObserver(stage: Stage, testInfo: TestInfo, options: SessionPairOptions = {}) {
  const pair = await startSessionPair(stage, testInfo, { hostScreen: HOST_SCREEN, ...options });
  const sink = await stage.sink({ display: pair.displayA.display, ...SINK });
  const origin = await calibrateContentOrigin(sink.page, (x, y) => xdotool(pair.displayA.display, 'mousemove', x, y), { x: SINK.x + 400, y: SINK.y + 300 });
  const videoRect = await elementScreenRect(pair.b, pair.viewerPage, video);
  const toViewer = (clientX: number, clientY: number) => remotePointOnViewerScreen({ x: origin.x + clientX, y: origin.y + clientY }, HOST_SCREEN, videoRect);
  const clickOnB = async (point: { x: number; y: number }) => {
    await xdotool(pair.displayB.display, 'mousemove', point.x, point.y);
    await xdotool(pair.displayB.display, 'click', 1);
  };
  return { pair, sink, button: toViewer(100, 100), field: toViewer(190, 45), clickOnB };
}

test('control revoked by the host stops remote input immediately and releases held keys', async ({ stage }, testInfo) => {
  test.setTimeout(180_000);
  const { pair, sink, button, field, clickOnB } = await sessionWithObserver(stage, testInfo);
  const { viewerPage, indicator, displayA, displayB } = pair;
  const root = viewerPage.getByTestId('viewer-root');
  const controlToggle = indicator.locator('[data-perm="control"]');

  // remote input works: a click, then a key in the text field
  await sink.clear();
  await clickOnB(button);
  await expect.poll(async () => (await sink.events('click')).length, { timeout: 10_000, message: pair.dump() }).toBe(1);
  await clickOnB(field);
  await expect.poll(() => sink.page.evaluate(() => document.activeElement?.id)).toBe('field');
  await expect.poll(() => viewerPage.evaluate(() => document.hasFocus())).toBe(true);
  await sink.clear();
  await xdotool(displayB.display, 'key', 'a');
  await expect.poll(async () => (await sink.events('keyup')).map((e) => e.code), { timeout: 10_000 }).toEqual(['KeyA']);

  // B holds Shift down ...
  await sink.clear();
  await xdotool(displayB.display, 'keydown', 'shift');
  await expect.poll(async () => (await sink.events('keydown')).map((e) => e.code), { timeout: 10_000 }).toEqual(['ShiftLeft']);
  expect(await sink.events('keyup')).toHaveLength(0);

  // ... and the host user takes control away: the held key is released on A at once
  await expect(controlToggle).toHaveAttribute('aria-pressed', 'true');
  await controlToggle.click();
  await expect(controlToggle).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(async () => (await sink.events('keyup')).map((e) => e.code), { timeout: 5_000, message: pair.dump() }).toEqual(['ShiftLeft']);
  await expect(root).toHaveAttribute('data-control', '0', { timeout: 10_000 });
  await expect(indicator.getByTestId('mode')).toHaveText('solo ve la pantalla');
  await xdotool(displayB.display, 'keyup', 'shift');

  // nothing B does reaches A any more: no click, no key, no pointer movement
  await sink.clear();
  await clickOnB(button);
  await clickOnB(field);
  await xdotool(displayB.display, 'key', '--delay', 40, 'x', 'y', 'Return');
  await xdotool(displayB.display, 'mousemove', button.x + 30, button.y + 10);
  await pause(1_500);
  expect((await sink.events()).filter((e) => ['click', 'mousedown', 'mouseup', 'keydown', 'keyup', 'mousemove', 'input'].includes(e.type))).toEqual([]);
  // a key pressed locally on A arrives clean (no modifier left held by the session)
  await xdotool(displayA.display, 'key', 'z');
  await expect.poll(async () => (await sink.events('keydown')).map((e) => [e.code, e.shift, e.ctrl, e.alt, e.meta])).toEqual([['KeyZ', false, false, false, false]]);
  // the picture keeps coming and the session is the same one
  await expect(root).toHaveAttribute('data-video', '1');
  await expectSessionAlive(pair);

  // control granted again: input works again
  await controlToggle.click();
  await expect(controlToggle).toHaveAttribute('aria-pressed', 'true');
  await expect(root).toHaveAttribute('data-control', '1', { timeout: 10_000 });
  await sink.clear();
  await clickOnB(button);
  await expect.poll(async () => (await sink.events('click')).length, { timeout: 10_000 }).toBe(1);
  await expectSessionAlive(pair);
});

test('text keyboard mode: characters typed on the viewer arrive as text on the host', async ({ stage }, testInfo) => {
  test.setTimeout(180_000);
  const { pair, sink, field, clickOnB } = await sessionWithObserver(stage, testInfo, { viewerConfig: { viewer: { keyboardMode: 'text' } } });
  const { viewerPage, displayB } = pair;
  const root = viewerPage.getByTestId('viewer-root');
  await expect(root).toHaveAttribute('data-keyboard', 'text');

  await clickOnB(field);
  await expect.poll(() => sink.page.evaluate(() => document.activeElement?.id)).toBe('field');
  await expect.poll(() => viewerPage.evaluate(() => document.hasFocus())).toBe(true);
  await sink.clear();
  await xdotool(displayB.display, 'type', '--delay', 60, 'hola Mundo 42');
  const value = () => sink.page.evaluate(() => (document.getElementById('field') as HTMLInputElement).value);
  await expect.poll(value, { timeout: 15_000, message: pair.dump() }).toBe('hola Mundo 42');
  // characters outside the host's keyboard layout arrive too (they are injected as text, not as keys)
  await xdotool(displayB.display, 'type', '--delay', 80, ' año €');
  await expect.poll(value, { timeout: 15_000, message: pair.dump() }).toBe('hola Mundo 42 año €');
  // keys that are not text still travel as physical keys
  await sink.clear();
  await xdotool(displayB.display, 'key', 'BackSpace');
  await expect.poll(value, { timeout: 10_000 }).toBe('hola Mundo 42 año ');
  expect((await sink.events('keydown')).map((e) => e.code)).toContain('Backspace');
  await expectSessionAlive(pair);
});
