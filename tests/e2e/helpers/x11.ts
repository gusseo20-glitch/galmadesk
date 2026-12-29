// X11 helpers: full-display screenshots, xdotool wrappers, window lookup.
// These talk to a display purely through the X protocol (DISPLAY=:N), i.e. they are independent of
// Electron/Playwright and can be used to verify what really is on a screen or to inject OS-level input.
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const execFileP = promisify(execFile);

export type ScreenshotMethod = 'import' | 'xwd' | 'ffmpeg';

/**
 * Captures the whole X display (root window, i.e. everything a user would see) to a PNG.
 *  - 'import'  ImageMagick `import -window root`  (default; simplest)
 *  - 'xwd'     `xwd -root | convert xwd:- png:`    (no ImageMagick X delegate needed)
 *  - 'ffmpeg'  `ffmpeg -f x11grab -frames:v 1`     (same code path as video recording)
 */
export async function screenshotDisplay(display: string, file: string, method: ScreenshotMethod = 'import'): Promise<string> {
  mkdirSync(dirname(file), { recursive: true });
  const env = { ...process.env, DISPLAY: display };
  if (method === 'import') {
    await execFileP('import', ['-display', display, '-window', 'root', file], { env });
  } else if (method === 'xwd') {
    await new Promise<void>((resolve, reject) => {
      const xwd = spawn('xwd', ['-display', display, '-root', '-silent'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      const conv = spawn('convert', ['xwd:-', file], { stdio: ['pipe', 'ignore', 'pipe'] });
      let err = '';
      xwd.stderr.on('data', (d) => { err += d; });
      conv.stderr.on('data', (d) => { err += d; });
      xwd.stdout.pipe(conv.stdin);
      xwd.on('error', reject);
      conv.on('error', reject);
      conv.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`xwd|convert failed (${code}): ${err}`))));
    });
  } else {
    const { stdout } = await execFileP('xdpyinfo', ['-display', display]);
    const m = /dimensions:\s+(\d+x\d+) pixels/.exec(stdout);
    if (!m) throw new Error('cannot determine display size');
    await execFileP('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'x11grab', '-draw_mouse', '0', '-video_size', m[1]!, '-i', display, '-frames:v', '1', file], { env });
  }
  return file;
}

/** Average colour of a rectangle of the display, as [r,g,b] 0..255. Handy for "is the window really painted here" asserts. */
export async function averageColor(display: string, rect: { x: number; y: number; width: number; height: number }): Promise<[number, number, number]> {
  const { stdout } = await execFileP('sh', ['-c',
    `xwd -display ${display} -root -silent | convert xwd:- -crop ${rect.width}x${rect.height}+${rect.x}+${rect.y} +repage -resize '1x1!' -format '%[fx:int(255*r+.5)],%[fx:int(255*g+.5)],%[fx:int(255*b+.5)]' info:-`]);
  const [r = NaN, g = NaN, b = NaN] = stdout.trim().split(',').map(Number);
  return [r, g, b];
}

/** Runs xdotool against a display. Returns trimmed stdout. */
export async function xdotool(display: string, ...args: (string | number)[]): Promise<string> {
  // LC_ALL must be a UTF-8 locale: in the C locale `xdotool type` rejects non-ASCII text
  // ("Invalid multi-byte sequence encountered").
  const { stdout } = await execFileP('xdotool', args.map(String), { env: { ...process.env, DISPLAY: display, LC_ALL: 'C.UTF-8' } });
  return stdout.trim();
}

export interface PointerLocation { x: number; y: number; screen: number; window: number; }
export async function getPointer(display: string): Promise<PointerLocation> {
  const out = await xdotool(display, 'getmouselocation', '--shell');
  const kv = Object.fromEntries(out.split('\n').map((l) => l.split('=') as [string, string]));
  return { x: Number(kv.X), y: Number(kv.Y), screen: Number(kv.SCREEN), window: Number(kv.WINDOW) };
}

export interface XWindowInfo { id: number; idHex: string; x: number; y: number; width: number; height: number; mapState: string; name: string; }

/** Absolute geometry of an X window (root-relative, as xwininfo reports it). */
export async function xwininfo(display: string, windowId: number | 'root'): Promise<XWindowInfo> {
  const args = ['-display', display, ...(windowId === 'root' ? ['-root'] : ['-id', String(windowId)])];
  const { stdout } = await execFileP('xwininfo', args);
  const num = (re: RegExp) => Number((re.exec(stdout) ?? [])[1]);
  const idHex = (/Window id: (0x[0-9a-f]+)/i.exec(stdout) ?? [])[1] ?? '0x0';
  return {
    id: Number(idHex),
    idHex,
    x: num(/Absolute upper-left X:\s+(-?\d+)/),
    y: num(/Absolute upper-left Y:\s+(-?\d+)/),
    width: num(/Width:\s+(\d+)/),
    height: num(/Height:\s+(\d+)/),
    mapState: (/Map State:\s+(\w+)/.exec(stdout) ?? [])[1] ?? '',
    name: (/Window id: 0x[0-9a-f]+ "(.*)"/i.exec(stdout) ?? [])[1] ?? '',
  };
}

/** Visible top-level windows of a process (by _NET_WM_PID), independent of the app's own claims. */
export async function findWindowsByPid(display: string, pid: number): Promise<XWindowInfo[]> {
  let ids: string[] = [];
  try {
    ids = (await xdotool(display, 'search', '--onlyvisible', '--pid', pid)).split('\n').filter(Boolean);
  } catch { /* xdotool exits 1 when nothing matches */ }
  return Promise.all(ids.map((id) => xwininfo(display, Number(id))));
}

/** Visible windows whose title matches the regexp. */
export async function findWindowsByName(display: string, nameRegex: string): Promise<XWindowInfo[]> {
  let ids: string[] = [];
  try {
    ids = (await xdotool(display, 'search', '--onlyvisible', '--name', nameRegex)).split('\n').filter(Boolean);
  } catch { /* none */ }
  return Promise.all(ids.map((id) => xwininfo(display, Number(id))));
}

/** The X window that currently has input focus (0 if none / PointerRoot). */
export async function getFocusedWindow(display: string): Promise<number> {
  try { return Number(await xdotool(display, 'getwindowfocus')); } catch { return 0; }
}

/** _NET_ACTIVE_WINDOW as the window manager reports it (0 without a WM). */
export async function getActiveWindow(display: string): Promise<number> {
  try {
    const { stdout } = await execFileP('xprop', ['-display', display, '-root', '_NET_ACTIVE_WINDOW']);
    const m = /window id # (0x[0-9a-f]+)/i.exec(stdout);
    return m ? Number(m[1]) : 0;
  } catch { return 0; }
}

/** Raw property dump of a window (e.g. _NET_WM_STATE, _NET_FRAME_EXTENTS). */
export async function xprop(display: string, windowId: number, ...props: string[]): Promise<string> {
  const { stdout } = await execFileP('xprop', ['-display', display, '-id', String(windowId), ...props]);
  return stdout.trim();
}

/**
 * Permanently maps extra keysyms (e.g. 'ntilde', 'EuroSign', 'ssharp') onto unused keycodes of a display.
 * Call it right after the display starts, BEFORE launching the apps that will receive the keys.
 *
 * Why: `xdotool type` handles a character that is not on the current layout by remapping a spare keycode
 * just for that key press and restoring it afterwards; Chromium/Electron often look the key up after the
 * mapping is gone and drop the character (measured: 11-19 of 20 runs correct, at any --delay). With the
 * keysyms mapped up front there is no remapping and typing is reliable (20/20).
 */
export async function addKeysyms(display: string, keysyms: string[]): Promise<Record<string, number>> {
  const env = { ...process.env, DISPLAY: display };
  const { stdout } = await execFileP('xmodmap', ['-pke'], { env });
  const free = stdout.split('\n')
    .map((l) => /^keycode\s+(\d+) =\s*$/.exec(l))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => Number(m[1]))
    .filter((code) => code > 8)
    .reverse();                                    // take them from the top of the range
  if (free.length < keysyms.length) throw new Error(`only ${free.length} unused keycodes on ${display}`);
  const mapping: Record<string, number> = {};
  const args: string[] = [];
  keysyms.forEach((sym, i) => { mapping[sym] = free[i]!; args.push('-e', `keycode ${free[i]} = ${sym}`); });
  await execFileP('xmodmap', args, { env });
  return mapping;
}
