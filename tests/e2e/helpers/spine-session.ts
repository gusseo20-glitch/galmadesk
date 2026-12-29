// Helpers for two-instance session tests: finding the per-role windows of an instance and reading
// pixels of the remote picture inside the viewer window.
import type { Page } from '@playwright/test';
import type { AppInstance } from './app.ts';

export type WindowRoleName = 'main' | 'accept' | 'indicator' | 'viewer' | 'host';
const ROLE_PAGE: Record<WindowRoleName, string> = { main: 'index.html', accept: 'accept.html', indicator: 'indicator.html', viewer: 'session.html', host: 'host.html' };

/** Windows of `role` that are open right now (the hidden host engine is a window too). */
export function windowsOfRole(inst: Pick<AppInstance, 'app'>, role: WindowRoleName): Page[] {
  return inst.app.windows().filter((page) => !page.isClosed() && page.url().endsWith(`/${ROLE_PAGE[role]}`));
}

/** Waits until the instance has a window of `role` (optionally: one that is not in `except`) and returns it. */
export async function waitForWindow(inst: Pick<AppInstance, 'app' | 'label'>, role: WindowRoleName, options: { timeoutMs?: number; except?: Page[] } = {}): Promise<Page> {
  const deadline = Date.now() + (options.timeoutMs ?? 15_000);
  for (;;) {
    const page = windowsOfRole(inst, role).find((candidate) => !(options.except ?? []).includes(candidate));
    if (page) {
      await page.waitForLoadState('domcontentloaded');
      return page;
    }
    if (Date.now() > deadline) throw new Error(`${inst.label}: no "${role}" window appeared (open: ${inst.app.windows().map((p) => p.url()).join(', ')})`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Waits until the instance has no window of `role` left. */
export async function waitForNoWindow(inst: Pick<AppInstance, 'app' | 'label'>, role: WindowRoleName, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (windowsOfRole(inst, role).length > 0) {
    if (Date.now() > deadline) throw new Error(`${inst.label}: the "${role}" window is still open`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

export interface VideoSample { videoWidth: number; videoHeight: number; colors: Array<[number, number, number]>; }

/**
 * Colours of the frame currently shown by a <video>, at points given in SOURCE pixels of a frame of
 * `sourceSize` (e.g. host screen coordinates on a 1280x800 display). Each colour is the mean of a
 * 5x5 block, which makes the reading robust against codec noise.
 */
export async function sampleVideo(page: Page, selector: string, sourceSize: { width: number; height: number }, points: Array<{ x: number; y: number }>): Promise<VideoSample> {
  return page.locator(selector).evaluate((element, args) => {
    const video = element as HTMLVideoElement;
    if (!video.videoWidth || !video.videoHeight) return { videoWidth: 0, videoHeight: 0, colors: [] };
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const context = canvas.getContext('2d', { willReadFrequently: true })!;
    context.drawImage(video, 0, 0);
    const colors = args.points.map((point): [number, number, number] => {
      const cx = Math.round(((point.x + 0.5) / args.sourceSize.width) * video.videoWidth);
      const cy = Math.round(((point.y + 0.5) / args.sourceSize.height) * video.videoHeight);
      const x0 = Math.max(0, Math.min(video.videoWidth - 5, cx - 2));
      const y0 = Math.max(0, Math.min(video.videoHeight - 5, cy - 2));
      const data = context.getImageData(x0, y0, 5, 5).data;
      const sum = [0, 0, 0];
      for (let i = 0; i < data.length; i += 4) { sum[0]! += data[i]!; sum[1]! += data[i + 1]!; sum[2]! += data[i + 2]!; }
      return [Math.round(sum[0]! / 25), Math.round(sum[1]! / 25), Math.round(sum[2]! / 25)];
    });
    return { videoWidth: video.videoWidth, videoHeight: video.videoHeight, colors };
  }, { sourceSize, points });
}

/**
 * Where a point of the remote screen (source pixels) is on the VIEWER's display, for a <video>
 * rendered with `object-fit: contain`. `videoRect` is the element's screen rectangle.
 */
export function remotePointOnViewerScreen(point: { x: number; y: number }, sourceSize: { width: number; height: number }, videoRect: { x: number; y: number; width: number; height: number }): { x: number; y: number } {
  const scale = Math.min(videoRect.width / sourceSize.width, videoRect.height / sourceSize.height);
  const left = videoRect.x + (videoRect.width - sourceSize.width * scale) / 2;
  const top = videoRect.y + (videoRect.height - sourceSize.height * scale) / 2;
  return { x: Math.round(left + (point.x + 0.5) * scale), y: Math.round(top + (point.y + 0.5) * scale) };
}

export function colorDistance(a: readonly number[], b: readonly number[]): number {
  return Math.max(Math.abs(a[0]! - b[0]!), Math.abs(a[1]! - b[1]!), Math.abs(a[2]! - b[2]!));
}
