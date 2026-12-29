// Starts a PACKAGED GalmaDesk executable with a throw-away profile and checks that it comes up.
// Works on release (fused) builds: it only looks at the process from the outside.
//
//   node scripts/smoke-packaged.mjs <executable> [--seconds 8] [--screenshot file.png] [-- <app arguments>]
//
// Passes when the process is still alive after --seconds and, on Linux with DISPLAY + xdotool,
// when a visible window of class "galmadesk" exists (its geometry is printed; --screenshot saves the
// whole display with ImageMagick `import`). On Windows and macOS only the "still alive" part runs.
//
// The profile goes to a temporary directory (GALMADESK_USER_DATA) that is removed afterwards.
// Inside containers pass the Chromium switch after "--":  ... -- --no-sandbox
//
// TODO(self-test): when the app implements `--self-test` (start, load the input backend, print one
// JSON line, exit 0/1), add `--self-test` here: run it instead of the wait loop and use its exit code.
// The CI workflow already has a marked step for it (.github/workflows/build.yml).
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const argv = process.argv.slice(2)
const sep = argv.indexOf('--')
const own = sep === -1 ? argv : argv.slice(0, sep)
const appArgs = sep === -1 ? [] : argv.slice(sep + 1)
let exe = null
let seconds = 8
let screenshot = null
for (let i = 0; i < own.length; i++) {
  if (own[i] === '--seconds') seconds = Number(own[++i])
  else if (own[i] === '--screenshot') screenshot = path.resolve(own[++i])
  else if (!exe) exe = path.resolve(own[i])
  else exe = null
}
if (!exe || !Number.isFinite(seconds) || seconds <= 0) {
  console.error('usage: node scripts/smoke-packaged.mjs <executable> [--seconds 8] [--screenshot file.png] [-- <app arguments>]')
  process.exit(2)
}
if (!fs.existsSync(exe)) {
  console.error(`[smoke] not found: ${exe}`)
  process.exit(2)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const has = (cmd) => spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { stdio: 'ignore' }).status === 0
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'galmadesk-smoke-'))
const canSeeWindows = process.platform === 'linux' && !!process.env.DISPLAY && has('xdotool')

const env = { ...process.env, GALMADESK_USER_DATA: profile, GALMADESK_E2E: '1' }
delete env.NODE_OPTIONS
delete env.ELECTRON_RUN_AS_NODE
const child = spawn(exe, appArgs, { env, stdio: ['ignore', 'pipe', 'pipe'] })
let output = ''
child.stdout.on('data', (d) => (output += d))
child.stderr.on('data', (d) => (output += d))
let exited = null
child.on('exit', (code, signal) => (exited = { code, signal }))
child.on('error', (err) => (exited = { code: null, signal: null, error: err.message }))

function visibleWindows() {
  const r = spawnSync('xdotool', ['search', '--onlyvisible', '--class', 'galmadesk'], { encoding: 'utf8' })
  return r.status === 0 ? r.stdout.split('\n').filter(Boolean) : []
}

const result = { exe, pid: child.pid, alive: false, window: null, screenshot: null }
const deadline = Date.now() + seconds * 1000
let windowId = null
while (Date.now() < deadline && exited === null) {
  await sleep(250)
  if (canSeeWindows && windowId === null) windowId = visibleWindows()[0] ?? null
}
result.alive = exited === null
if (result.alive && canSeeWindows) {
  // give a slow start a little more time before calling it a failure
  for (let i = 0; i < 40 && windowId === null && exited === null; i++) {
    await sleep(250)
    windowId = visibleWindows()[0] ?? null
  }
  if (windowId !== null) {
    const geo = spawnSync('xdotool', ['getwindowgeometry', '--shell', windowId], { encoding: 'utf8' }).stdout
    const name = spawnSync('xdotool', ['getwindowname', windowId], { encoding: 'utf8' }).stdout.trim()
    const num = (k) => Number(new RegExp(`${k}=(\\d+)`).exec(geo)?.[1] ?? NaN)
    result.window = { id: windowId, title: name, width: num('WIDTH'), height: num('HEIGHT') }
    if (screenshot && has('import')) {
      spawnSync('import', ['-window', 'root', screenshot])
      if (fs.existsSync(screenshot)) result.screenshot = screenshot
    }
  }
}

// stop what we started (and only that)
if (exited === null) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' })
  else child.kill('SIGTERM')
  for (let i = 0; i < 20 && exited === null; i++) await sleep(250)
  if (exited === null) child.kill('SIGKILL')
  for (let i = 0; i < 8 && exited === null; i++) await sleep(250)
}
fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })

const ok = result.alive && (!canSeeWindows || result.window !== null)
console.log(JSON.stringify({ ok, ...result, windowCheck: canSeeWindows ? 'xdotool' : 'skipped (no X display or no xdotool)' }))
if (!ok) {
  if (!result.alive) console.error(`[smoke] the app exited early: ${JSON.stringify(exited)}`)
  else console.error('[smoke] the app is running but showed no visible window')
  console.error(`[smoke] --- app output ---\n${output.trim().split('\n').slice(-40).join('\n')}`)
}
process.exit(ok ? 0 : 1)
