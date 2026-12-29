// Two real instances with a live session between them, for the feature specs: a signaling server on
// a random port, host A and viewer B each on its own X display, profile and HOME (so each has its own
// downloads folder), the request typed at B and accepted at A with the real dialog.
import type { Page, TestInfo } from '@playwright/test';
import { expect } from '@playwright/test';
import { createHash } from 'node:crypto';
import { createReadStream, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Stage } from '../fixtures.ts';
import { elementScreenRect, type AppInstance } from './app.ts';
import { calibrateContentOrigin, type Sink } from './sink.ts';
import { xdotool } from './x11.ts';
import { startSignalingServer, type TestSignalingServer } from './spine-server.ts';
import { remotePointOnViewerScreen, waitForNoWindow, waitForWindow } from './spine-session.ts';
import type { XvfbHandle } from './xvfb.ts';

export interface SessionPairOptions {
  hostScreen?: { width: number; height: number };
  viewerScreen?: { width: number; height: number };
  /** Written to the profile's config.json before launch (partial: missing values get their defaults). */
  hostConfig?: Record<string, unknown>;
  viewerConfig?: Record<string, unknown>;
  /** Runs after both instances are online and before B connects. */
  beforeConnect?: (pair: Pick<SessionPair, 'a' | 'b' | 'displayA' | 'displayB'>) => Promise<void>;
}

export interface SessionPair {
  server: TestSignalingServer;
  a: AppInstance;
  b: AppInstance;
  displayA: XvfbHandle;
  displayB: XvfbHandle;
  /** B's viewer window, `connected` with video. */
  viewerPage: Page;
  /** A's indicator window. */
  indicator: Page;
  /** HOME of each instance. */
  homeA: string;
  homeB: string;
  /** `<Downloads>/GalmaDesk` of each instance. */
  downloadsA: string;
  downloadsB: string;
  /** The security code both sides showed. */
  code: string;
  /** Application log lines of both instances, for error messages. */
  dump(): string;
}

/** The host user reads the request and clicks Aceptar once the button is armed. */
export async function acceptIncoming(host: AppInstance, viewerPage: Page): Promise<string> {
  const dialog = await waitForWindow(host, 'accept');
  await expect(dialog.getByTestId('accept-dialog')).toBeVisible();
  const code = (await dialog.getByTestId('sas').innerText()).trim();
  expect(code).toMatch(/^\d{3} \d{3}$/);
  await expect(viewerPage.getByTestId('viewer-sas')).toHaveText(code);
  await expect(dialog.getByTestId('accept')).not.toHaveAttribute('aria-disabled', 'true', { timeout: 5_000 });
  await dialog.getByTestId('accept').click();
  return code;
}

export async function startSessionPair(stage: Stage, testInfo: TestInfo, options: SessionPairOptions = {}): Promise<SessionPair> {
  const server = await startSignalingServer();
  stage.onTeardown(() => server.close());
  const [displayA, displayB] = await Promise.all([
    stage.display('a', options.hostScreen ?? { width: 1280, height: 800 }),
    stage.display('b', options.viewerScreen ?? { width: 1600, height: 1000 }),
  ]);
  const prepare = (label: string, config: Record<string, unknown> | undefined) => {
    const home = testInfo.outputPath(`home-${label}`);
    const userDataDir = testInfo.outputPath(`profile-${label}`);
    mkdirSync(path.join(home, 'Downloads'), { recursive: true });
    mkdirSync(userDataDir, { recursive: true });
    // Without this file Chromium takes HOME itself as the downloads folder.
    mkdirSync(path.join(home, '.config'), { recursive: true });
    writeFileSync(path.join(home, '.config', 'user-dirs.dirs'), 'XDG_DOWNLOAD_DIR="$HOME/Downloads"\n');
    if (config) writeFileSync(path.join(userDataDir, 'config.json'), JSON.stringify(config));
    const env = { GALMADESK_SERVER_URL: server.url, GALMADESK_LANG: 'es', HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DOWNLOAD_DIR: path.join(home, 'Downloads') };
    return { home, userDataDir, env };
  };
  const pa = prepare('a', options.hostConfig);
  const pb = prepare('b', options.viewerConfig);
  const [a, b] = await Promise.all([
    stage.launch({ display: displayA.display, label: 'a', env: pa.env, userDataDir: pa.userDataDir }),
    stage.launch({ display: displayB.display, label: 'b', env: pb.env, userDataDir: pb.userDataDir }),
  ]);
  const dump = (): string => [...a.logs.map((line) => `a| ${line}`), ...b.logs.map((line) => `b| ${line}`)].filter((line) => line.includes('[galmadesk]')).join('\n');
  for (const inst of [a, b]) {
    await expect(inst.home.getByTestId('my-id')).toHaveText(/^\d{3} \d{3} \d{3}$/, { timeout: 20_000 });
    await expect(inst.home.getByTestId('device-status')).toContainText('En línea');
  }
  const idA = (await a.home.getByTestId('my-id').innerText()).trim();
  // The person at A puts the app out of the way: remote input never reaches GalmaDesk's own windows.
  await a.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.minimize());
  await options.beforeConnect?.({ a, b, displayA, displayB });

  await b.home.getByTestId('remote-id').fill(idA);
  await b.home.getByTestId('connect').click();
  const viewerPage = await waitForWindow(b, 'viewer');
  await expect(viewerPage.getByTestId('viewer-root')).toHaveAttribute('data-phase', 'awaiting-auth', { timeout: 15_000 });
  const code = await acceptIncoming(a, viewerPage);
  const indicator = await waitForWindow(a, 'indicator');
  await expect(indicator.getByTestId('indicator')).toBeVisible();
  try {
    await expect(viewerPage.getByTestId('viewer-root')).toHaveAttribute('data-phase', 'connected', { timeout: 40_000 });
    await expect(viewerPage.getByTestId('viewer-root')).toHaveAttribute('data-video', '1', { timeout: 20_000 });
  } catch (error) {
    (error as Error).message += `\n${dump()}`;
    throw error;
  }
  await waitForNoWindow(a, 'accept');
  return {
    server, a, b, displayA, displayB, viewerPage, indicator, code, dump,
    homeA: pa.home, homeB: pb.home,
    downloadsA: path.join(pa.home, 'Downloads', 'GalmaDesk'),
    downloadsB: path.join(pb.home, 'Downloads', 'GalmaDesk'),
  };
}

export function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(file).on('data', (chunk) => hash.update(chunk)).on('error', reject).on('end', () => resolve(hash.digest('hex')));
  });
}

/** The session is still the same live one: connected, with video, same security code, no renderer errors so far. */
export async function expectSessionAlive(pair: SessionPair): Promise<void> {
  await expect(pair.viewerPage.getByTestId('viewer-root')).toHaveAttribute('data-phase', 'connected');
  await expect(pair.viewerPage.getByTestId('viewer-root')).toHaveAttribute('data-connection', 'open');
  expect(pair.a.proc.exitCode).toBeNull();
  expect(pair.b.proc.exitCode).toBeNull();
  const errors = [...pair.a.logs, ...pair.b.logs].filter((line) => /renderer-error|renderer-crash|fatal/.test(line));
  expect(errors).toEqual([]);
}

export interface ObservedSession {
  pair: SessionPair;
  /** An independent browser window on A's display that records the input events it receives. */
  sink: Sink;
  /** Where the observer's button and text field are on B's screen (inside the remote picture). */
  button: { x: number; y: number };
  field: { x: number; y: number };
  /** A real pointer click on B's display. */
  clickOnB(point: { x: number; y: number }): Promise<void>;
}

const OBSERVER_WINDOW = { x: 30, y: 30, width: 820, height: 560 };

/** A live session plus the observer window on A (the host screen is 1280x800 unless said otherwise). */
export async function startObservedSession(stage: Stage, testInfo: TestInfo, options: SessionPairOptions = {}): Promise<ObservedSession> {
  const hostScreen = options.hostScreen ?? { width: 1280, height: 800 };
  const pair = await startSessionPair(stage, testInfo, { ...options, hostScreen });
  const sink = await stage.sink({ display: pair.displayA.display, ...OBSERVER_WINDOW });
  const origin = await calibrateContentOrigin(sink.page, (x, y) => xdotool(pair.displayA.display, 'mousemove', x, y), { x: OBSERVER_WINDOW.x + 400, y: OBSERVER_WINDOW.y + 300 });
  const videoRect = await elementScreenRect(pair.b, pair.viewerPage, '[data-testid="viewer-video"]');
  const toViewer = (clientX: number, clientY: number) => remotePointOnViewerScreen({ x: origin.x + clientX, y: origin.y + clientY }, hostScreen, videoRect);
  const clickOnB = async (point: { x: number; y: number }): Promise<void> => {
    await xdotool(pair.displayB.display, 'mousemove', point.x, point.y);
    await xdotool(pair.displayB.display, 'click', 1);
  };
  return { pair, sink, button: toViewer(100, 100), field: toViewer(190, 45), clickOnB };
}
