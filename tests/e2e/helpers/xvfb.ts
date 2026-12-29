// Xvfb / window-manager lifecycle helpers for e2e tests.
// Only erasable TypeScript syntax is used, so this file runs unchanged under
//   - the @playwright/test runner (its built-in transform),
//   - vitest,
//   - plain `node file.ts` (Node >= 22.18 strips types natively).
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

export interface XvfbOptions {
  /** Inclusive range of display numbers to try; the first free one is used. Default 200..399. */
  displayRange?: [number, number];
  width?: number;
  height?: number;
  depth?: number;
  /** Extra Xvfb args, e.g. ['-dpi', '96']. */
  extraArgs?: string[];
  /** How long to wait for the server to report readiness, per attempt. */
  readyTimeoutMs?: number;
}

export interface XvfbHandle {
  /** e.g. ":140" – put this in the DISPLAY env var of the process under test. */
  display: string;
  displayNumber: number;
  pid: number;
  width: number;
  height: number;
  depth: number;
  /** Milliseconds between spawn and the server reporting ready. */
  startupMs: number;
  /** Last lines the server wrote to stderr (useful in failure reports). */
  stderr(): string;
  /** Stops window managers started via startWindowManager() and then the X server. Idempotent. */
  stop(): Promise<void>;
  /** Children (window manager, recorders…) that must die before the server. */
  _children: ChildProcess[];
}

const live = new Set<ChildProcess>();
let exitHookInstalled = false;
function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  // Last-resort cleanup if the test process dies without running teardown.
  process.on('exit', () => {
    for (const child of live) {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }
  });
}

function displayInUse(n: number): boolean {
  return existsSync(`/tmp/.X11-unix/X${n}`) || existsSync(`/tmp/.X${n}-lock`);
}

async function killAndWait(child: ChildProcess, graceMs = 2000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) { live.delete(child); return; }
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, graceMs);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    try { child.kill('SIGTERM'); } catch { clearTimeout(timer); resolve(); }
  });
  live.delete(child);
}

/**
 * Starts Xvfb on the first free display in `displayRange` and resolves once the server accepts
 * connections. Readiness is detected with `-displayfd`: Xvfb writes the display number to that
 * fd only after its sockets are listening, so there is no polling and no sleep.
 */
export async function startXvfb(options: XvfbOptions = {}): Promise<XvfbHandle> {
  const [from, to] = options.displayRange ?? [200, 399];
  const width = options.width ?? 1280;
  const height = options.height ?? 800;
  const depth = options.depth ?? 24;
  const readyTimeoutMs = options.readyTimeoutMs ?? 10_000;
  installExitHook();

  const errors: string[] = [];
  for (let n = from; n <= to; n++) {
    if (displayInUse(n)) { errors.push(`:${n} in use`); continue; }
    const t0 = performance.now();
    const child = spawn('Xvfb', [
      `:${n}`,
      '-screen', '0', `${width}x${height}x${depth}`,
      '-nolisten', 'tcp',
      '-noreset',            // keep server state when the last client disconnects
      '-displayfd', '3',     // readiness signal
      ...(options.extraArgs ?? []),
    ], { stdio: ['ignore', 'ignore', 'pipe', 'pipe'] });
    live.add(child);
    let stderr = '';
    child.stderr!.setEncoding('utf8').on('data', (d: string) => { stderr = (stderr + d).slice(-4000); });

    const ready = await new Promise<boolean>((resolve) => {
      let buf = '';
      const timer = setTimeout(() => resolve(false), readyTimeoutMs);
      const done = (ok: boolean) => { clearTimeout(timer); resolve(ok); };
      (child.stdio[3] as NodeJS.ReadableStream).on('data', (d: Buffer) => {
        buf += d.toString();
        if (buf.includes('\n')) done(buf.trim() === String(n));
      });
      child.once('exit', () => done(false));
      child.once('error', () => done(false));
    });

    if (!ready) {
      errors.push(`:${n} failed: ${stderr.trim().split('\n').pop() ?? 'no output'}`);
      await killAndWait(child, 500);
      continue;
    }

    let stopped = false;
    const handle: XvfbHandle = {
      display: `:${n}`,
      displayNumber: n,
      pid: child.pid!,
      width, height, depth,
      startupMs: Math.round(performance.now() - t0),
      stderr: () => stderr,
      _children: [],
      stop: async () => {
        if (stopped) return;
        stopped = true;
        for (const c of handle._children.splice(0).reverse()) await killAndWait(c);
        await killAndWait(child);
      },
    };
    return handle;
  }
  throw new Error(`startXvfb: no usable display in ${from}..${to}: ${errors.join('; ')}`);
}

export interface WindowManagerHandle { pid: number; name: string; startupMs: number; stop(): Promise<void>; }

/**
 * Starts openbox on the given display and resolves when it has announced itself as the
 * EWMH window manager (root property _NET_SUPPORTING_WM_CHECK). It is stopped automatically by
 * `xvfb.stop()`.
 */
export async function startWindowManager(xvfb: XvfbHandle, opts: { configFile?: string; readyTimeoutMs?: number } = {}): Promise<WindowManagerHandle> {
  const t0 = performance.now();
  const args = ['--sm-disable'];
  if (opts.configFile) args.push('--config-file', opts.configFile);
  const child = spawn('openbox', args, {
    env: { ...process.env, DISPLAY: xvfb.display },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  live.add(child);
  xvfb._children.push(child);
  let stderr = '';
  child.stderr!.setEncoding('utf8').on('data', (d: string) => { stderr = (stderr + d).slice(-2000); });

  const deadline = Date.now() + (opts.readyTimeoutMs ?? 10_000);
  for (;;) {
    if (child.exitCode !== null) throw new Error(`openbox exited early (${child.exitCode}): ${stderr}`);
    if (await hasWindowManager(xvfb.display)) break;
    if (Date.now() > deadline) throw new Error(`openbox not ready on ${xvfb.display}: ${stderr}`);
    await new Promise((r) => setTimeout(r, 25));
  }
  return {
    pid: child.pid!,
    name: 'openbox',
    startupMs: Math.round(performance.now() - t0),
    stop: async () => {
      const i = xvfb._children.indexOf(child);
      if (i >= 0) xvfb._children.splice(i, 1);
      await killAndWait(child);
    },
  };
}

/** True if an EWMH-compliant window manager owns the display. */
export async function hasWindowManager(display: string): Promise<boolean> {
  try {
    const { stdout } = await execFileP('xprop', ['-display', display, '-root', '_NET_SUPPORTING_WM_CHECK']);
    return /window id # 0x[0-9a-f]+/i.test(stdout);
  } catch {
    return false;
  }
}

/** Screen size as the X server reports it (independent check of what was requested). */
export async function displayDimensions(display: string): Promise<{ width: number; height: number }> {
  const { stdout } = await execFileP('xdpyinfo', ['-display', display]);
  const m = /dimensions:\s+(\d+)x(\d+) pixels/.exec(stdout);
  if (!m) throw new Error(`cannot parse xdpyinfo output for ${display}`);
  return { width: Number(m[1]), height: Number(m[2]) };
}
