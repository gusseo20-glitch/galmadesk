// Platform-services harness: runs src/main/services/platform-services.ts inside a real Electron main
// process against a private Xvfb + openbox (real screen, desktopCapturer, clipboard, powerSaveBlocker
// and the X11 injector), with fakes only for the other modules' services.
//
//   node tools/harness/input/services.mjs [auto|koffi|robotjs]
//
// Scratch dir: $GD_HARNESS_DIR, default <os tmp>/galmadesk-input-harness. Exit code 1 if a check fails.
import { build } from 'esbuild'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..', '..')
const WORK = path.resolve(process.env.GD_HARNESS_DIR || path.join(os.tmpdir(), 'galmadesk-input-harness'), 'services')
const ELECTRON = createRequire(import.meta.url)('electron')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const started = []

async function stopChild(child, graceMs = 2000) {
  if (child.exitCode !== null || child.signalCode !== null) return
  await new Promise((resolve) => {
    const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* gone */ } }, graceMs)
    child.once('exit', () => { clearTimeout(timer); resolve() })
    try { child.kill('SIGTERM') } catch { clearTimeout(timer); resolve() }
  })
}

async function main() {
  rmSync(WORK, { recursive: true, force: true })
  mkdirSync(path.join(WORK, 'build'), { recursive: true })
  const link = path.join(WORK, 'node_modules')
  if (!existsSync(link)) symlinkSync(path.join(ROOT, 'node_modules'), link, 'dir')
  const bundle = path.join(WORK, 'build', 'services.mjs')
  await build({
    entryPoints: [path.join(ROOT, 'src', 'main', 'services', 'platform-services.ts')],
    outfile: bundle, bundle: true, format: 'esm', platform: 'node', target: 'node22',
    external: ['electron', 'koffi', '@jitsi/robotjs'],
    alias: { '@shared': path.join(ROOT, 'src', 'shared') },
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
    logLevel: 'warning'
  })

  const xvfb = spawn('Xvfb', ['-displayfd', '3', '-screen', '0', '1920x1080x24', '-nolisten', 'tcp', '-noreset'], { stdio: ['ignore', 'ignore', 'pipe', 'pipe'] })
  started.push(xvfb)
  const number = await new Promise((resolve, reject) => {
    let buf = ''
    const timer = setTimeout(() => reject(new Error('Xvfb did not start')), 10_000)
    xvfb.stdio[3].on('data', (d) => { buf += d; if (buf.includes('\n')) { clearTimeout(timer); resolve(buf.trim()) } })
    xvfb.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Xvfb exited (${code})`)) })
  })
  const env = { ...process.env, DISPLAY: `:${number}`, GD_SERVICES_BUNDLE: bundle, GD_SERVICES_WORK: WORK, GD_BACKEND: process.argv[2] || 'auto', XDG_SESSION_TYPE: 'x11' }
  delete env.NODE_OPTIONS
  delete env.WAYLAND_DISPLAY
  const rc = path.join(WORK, 'openbox-rc.xml')
  writeFileSync(rc, '<?xml version="1.0" encoding="UTF-8"?>\n<openbox_config xmlns="http://openbox.org/3.4/rc">\n  <keyboard></keyboard>\n</openbox_config>\n')
  const wm = spawn('openbox', ['--sm-disable', '--config-file', rc], { env, stdio: 'ignore' })
  started.push(wm)
  for (let i = 0; i < 200; i++) {
    try {
      if (/window id/.test(execFileSync('xprop', ['-root', '_NET_SUPPORTING_WM_CHECK'], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))) break
    } catch { /* not yet */ }
    await sleep(25)
  }

  const child = spawn(ELECTRON, ['--no-sandbox', path.join(HERE, 'services-main.mjs'), `--user-data-dir=${path.join(WORK, 'profile')}`], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  started.push(child)
  let stderr = ''
  child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-6000) })
  const results = []
  let done = false
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    if (!line.startsWith('@@')) return
    const msg = JSON.parse(line.slice(2))
    if (msg.done) { done = true; return }
    if (msg.name === undefined) { console.log(`# ${JSON.stringify(msg)}`); return }
    results.push(msg)
    console.log(`${msg.pass ? 'PASS' : 'FAIL'}  ${msg.name}${!msg.pass && msg.detail !== undefined ? '  :: ' + JSON.stringify(msg.detail) : ''}`)
  })
  const timeout = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* gone */ } }, 60_000)
  await new Promise((resolve) => child.once('exit', resolve))
  clearTimeout(timeout)
  if (!done) console.log(`FAIL  the Electron process ended early\n${stderr}`)
  const passed = results.filter((r) => r.pass).length
  console.log(`# platform services: ${passed}/${results.length} checks passed`)
  return done && passed === results.length && results.length > 0
}

let ok = false
try {
  ok = await main()
} catch (error) {
  console.error(error)
} finally {
  for (const child of started.reverse()) await stopChild(child)
}
process.exit(ok ? 0 : 1)
