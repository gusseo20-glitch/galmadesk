// Shared fixture for e2e tests: one `stage` per test that owns every external resource the test
// creates (X displays, window managers, Electron instances, sink browsers) and tears them down in a
// fixed order. Having ONE owner matters: on failure the whole-display screenshots must be taken
// while all windows are still open, i.e. before anything is closed.
//
//   test('…', async ({ stage }) => {
//     const hostDisplay   = await stage.display('host');
//     const viewerDisplay = await stage.display('viewer', { width: 1024, height: 768 });
//     const host   = await stage.launch({ display: hostDisplay.display,   label: 'host' });
//     const viewer = await stage.launch({ display: viewerDisplay.display, label: 'viewer' });
//   });
import { test as base, expect, type TestInfo } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import { startXvfb, startWindowManager, type XvfbHandle, type XvfbOptions } from './helpers/xvfb.ts';
import { launchApp, type AppInstance, type LaunchOptions } from './helpers/app.ts';
import { launchChromiumSink, type Sink, type SinkOptions } from './helpers/sink.ts';
import { screenshotDisplay } from './helpers/x11.ts';

export interface DisplayOptions extends XvfbOptions {
  /** Start openbox on the display. Default true (needed for fullscreen/maximize/minimize/always-on-top and focus hand-over). */
  wm?: boolean;
}

/**
 * First display number the e2e tests may use. Every display is taken from the first FREE number in
 * [base, base + 199], so several test runs (e.g. different agents or CI jobs on one machine) can
 * overlap without agreeing on numbers beforehand.
 */
const DISPLAY_BASE = Number(process.env.GALMADESK_E2E_DISPLAY_BASE ?? 200);
const DISPLAY_SPAN = 200;

export class Stage {
  private testInfo: TestInfo;
  private displays: Array<{ name: string; xvfb: XvfbHandle }> = [];
  private apps: AppInstance[] = [];
  private cleanups: Array<() => Promise<unknown>> = [];
  private launches = 0;

  constructor(testInfo: TestInfo) { this.testInfo = testInfo; }

  /** Starts a fresh Xvfb (and openbox unless wm:false). ~20 ms + ~35 ms here, so one per test is fine. */
  async display(name: string, options: DisplayOptions = {}): Promise<XvfbHandle> {
    const xvfb = await startXvfb({ displayRange: [DISPLAY_BASE, DISPLAY_BASE + DISPLAY_SPAN - 1], ...options });
    this.displays.push({ name, xvfb });
    if (options.wm !== false) await startWindowManager(xvfb);
    return xvfb;
  }

  /**
   * Launches an instance of the app under test on a display.
   * Its profile lives in the test's own output folder (unique per test/retry/repeat). With
   * `preserveOutput: 'failures-only'` Playwright deletes that folder when the test passes and keeps it -
   * profile, app logs and all - when it fails, so nothing accumulates in /tmp and no cleanup can race with
   * a dying Electron process.
   */
  async launch(options: LaunchOptions): Promise<AppInstance> {
    const label = options.label ?? `app${this.launches}`;
    const userDataDir = options.userDataDir ?? this.testInfo.outputPath(`profile-${this.launches}-${label}`);
    this.launches++;
    const inst = await launchApp({ ...options, label, userDataDir });
    this.apps.push(inst);
    return inst;
  }

  /** Launches a headed Chromium "input sink" on a display. */
  async sink(options: SinkOptions): Promise<Sink> {
    const sink = await launchChromiumSink(options);
    this.cleanups.push(() => sink.close());
    return sink;
  }

  /** Registers extra cleanup (signaling server, temp dirs…). Runs after apps are closed, before displays stop. */
  onTeardown(fn: () => Promise<unknown>) { this.cleanups.push(fn); }

  /** Full-screen PNG of every display + every app log, attached to the test result. */
  async captureArtifacts(reason: string): Promise<void> {
    for (const { name, xvfb } of this.displays) {
      const file = this.testInfo.outputPath(`${reason}-display-${name}${xvfb.display.replace(':', '-')}.png`);
      try {
        await screenshotDisplay(xvfb.display, file);
        await this.testInfo.attach(`${reason}-display-${name}`, { path: file, contentType: 'image/png' });
      } catch (e) {
        console.error(`could not screenshot ${xvfb.display}: ${(e as Error).message}`);
      }
    }
    for (const inst of this.apps) {
      const file = this.testInfo.outputPath(`${reason}-${inst.label}.log`);
      writeFileSync(file, inst.logs.join('\n') + '\n');
      await this.testInfo.attach(`${reason}-log-${inst.label}`, { path: file, contentType: 'text/plain' });
    }
  }

  async teardown(): Promise<void> {
    const failed = this.testInfo.status !== this.testInfo.expectedStatus;
    if (failed || process.env.GALMADESK_E2E_KEEP_ARTIFACTS) await this.captureArtifacts(failed ? 'failure' : 'final');
    for (const inst of this.apps.splice(0).reverse()) await inst.close().catch((e) => console.error(`close ${inst.label}: ${e}`));
    for (const fn of this.cleanups.splice(0).reverse()) await fn().catch((e) => console.error(`cleanup: ${e}`));
    for (const { xvfb } of this.displays.splice(0).reverse()) await xvfb.stop();
  }
}

export const test = base.extend<{ stage: Stage }>({
  stage: async ({}, use, testInfo) => {
    const stage = new Stage(testInfo);
    try {
      await use(stage);
    } finally {
      await stage.teardown();
    }
  },
});

export { expect };
