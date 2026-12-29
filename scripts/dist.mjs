// Builds GalmaDesk packages: one entry point for the npm scripts and for CI.
//
//   node scripts/dist.mjs <linux|win|mac|host> [options] [-- <extra electron-builder arguments>]
//
//   host               the platform and CPU this command runs on (used by `npm run pack`)
//   --arch <a>[,<a>]   x64 | arm64 (default: linux x64, win x64, mac arm64,x64)
//   --dir              only the unpacked app directory (no installers)
//   --unfused          TEST build: Electron fuses left at their defaults, written to release-e2e/.
//                      Playwright can only attach to such a build (it needs --inspect). Never ship it.
//   --skip-build       reuse ./out instead of running electron-vite build
//   --out <dir>        output directory (default: release, or release-e2e with --unfused)
//
// Steps: 1. native binaries of the TARGET platform into node_modules (scripts/ensure-native.mjs);
//        2. electron-vite build, with the build-time default server if GALMADESK_DEFAULT_SERVER is set;
//        3. THIRD-PARTY-NOTICES.txt regenerated from that build (scripts/make-notices.mjs);
//        4. electron-builder (config: electron-builder.yml; scripts/after-pack.cjs verifies the result).
//
// Environment:
//   GALMADESK_DEFAULT_SERVER  ws:// or wss:// URL baked into the build as the default signaling server
//                             (reaches the main process as import.meta.env.MAIN_VITE_GALMADESK_DEFAULT_SERVER).
//   GALMADESK_REAL_WINE=1     Windows target on Linux/macOS: use the `wine` found on PATH instead of
//                             scripts/wine-shim (the shim is enough for NSIS and needs no Wine).
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureNative } from './ensure-native.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TARGETS = {
  linux: { platform: 'linux', flag: '--linux', archs: ['x64'] },
  win: { platform: 'win32', flag: '--win', archs: ['x64'] },
  mac: { platform: 'darwin', flag: '--mac', archs: ['arm64', 'x64'] }
}
// Electron's own defaults: what an unfused (test) build keeps.
const UNFUSED = {
  runAsNode: true,
  enableCookieEncryption: false,
  enableNodeOptionsEnvironmentVariable: true,
  enableNodeCliInspectArguments: true,
  enableEmbeddedAsarIntegrityValidation: false,
  onlyLoadAppFromAsar: false,
  grantFileProtocolExtraPrivileges: true
}

function fail(message) {
  console.error(`[dist] ${message}`)
  process.exit(1)
}

/** Parses the command line (`--print` shows the resulting electron-builder call without building). */
function parseArgs(argv) {
  const sep = argv.indexOf('--')
  const own = sep === -1 ? argv : argv.slice(0, sep)
  const extra = sep === -1 ? [] : argv.slice(sep + 1)
  const opts = { target: null, archs: null, dir: false, unfused: false, skipBuild: false, out: null, print: false, extra }
  for (let i = 0; i < own.length; i++) {
    const a = own[i]
    if (a === '--dir') opts.dir = true
    else if (a === '--unfused') opts.unfused = true
    else if (a === '--skip-build') opts.skipBuild = true
    else if (a === '--print') opts.print = true
    else if (a === '--arch') opts.archs = String(own[++i] ?? '').split(',').filter(Boolean)
    else if (a === '--out') opts.out = own[++i] ?? null
    else if (!a.startsWith('-') && opts.target === null) opts.target = a
    else fail(`unknown argument "${a}"`)
  }
  if (opts.target === 'host') {
    opts.target = { linux: 'linux', win32: 'win', darwin: 'mac' }[process.platform] ?? null
    opts.archs = opts.archs ?? [process.arch]
  }
  if (!opts.target || !TARGETS[opts.target]) fail('usage: node scripts/dist.mjs <linux|win|mac|host> [--arch x64,arm64] [--dir] [--unfused] [--skip-build] [--out <dir>] [-- <electron-builder args>]')
  const t = TARGETS[opts.target]
  opts.archs = opts.archs && opts.archs.length > 0 ? opts.archs : t.archs
  for (const a of opts.archs) if (!['x64', 'arm64'].includes(a)) fail(`unsupported arch "${a}" (x64 or arm64)`)
  opts.out = opts.out ?? (opts.unfused ? 'release-e2e' : 'release')
  return opts
}

/** Validates GALMADESK_DEFAULT_SERVER; returns '' when it is not set. */
function defaultServer() {
  const raw = (process.env.GALMADESK_DEFAULT_SERVER ?? '').trim()
  if (raw === '') return ''
  let url
  try {
    url = new URL(raw)
  } catch {
    fail(`GALMADESK_DEFAULT_SERVER is not a URL: "${raw}"`)
  }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') fail(`GALMADESK_DEFAULT_SERVER must start with ws:// or wss:// (got "${raw}")`)
  if (url.username || url.password) fail('GALMADESK_DEFAULT_SERVER must not contain credentials')
  return raw
}

function run(label, command, args, env) {
  console.log(`[dist] ${label}: ${command} ${args.join(' ')}`)
  const r = spawnSync(command, args, { cwd: ROOT, env, stdio: 'inherit', shell: process.platform === 'win32' })
  if (r.error) fail(`${label}: ${r.error.message}`)
  if (r.status !== 0) fail(`${label} failed (exit ${r.status ?? r.signal})`)
}

function bin(name) {
  return path.join(ROOT, 'node_modules', '.bin', process.platform === 'win32' ? `${name}.cmd` : name)
}

const opts = parseArgs(process.argv.slice(2))
const target = TARGETS[opts.target]
const server = defaultServer()

const builderArgs = [target.flag, ...opts.archs.map((a) => `--${a}`), '--publish', 'never', `-c.directories.output=${opts.out}`]
if (opts.dir) builderArgs.push('--dir')
if (opts.unfused) for (const [k, v] of Object.entries(UNFUSED)) builderArgs.push(`-c.electronFuses.${k}=${v}`)
builderArgs.push(...opts.extra)

const env = { ...process.env, GALMADESK_DEFAULT_SERVER: server, MAIN_VITE_GALMADESK_DEFAULT_SERVER: server }
// never pick up a code-signing identity from the machine by accident; real signing is opt-in (CSC_LINK...)
if (env.CSC_LINK === undefined && env.CSC_IDENTITY_AUTO_DISCOVERY === undefined) env.CSC_IDENTITY_AUTO_DISCOVERY = 'false'
let wine = 'not needed'
if (target.platform === 'win32' && process.platform !== 'win32') {
  if (process.env.GALMADESK_REAL_WINE === '1') wine = 'wine from PATH'
  else {
    env.PATH = `${path.join(ROOT, 'scripts', 'wine-shim')}${path.delimiter}${env.PATH ?? ''}`
    wine = 'scripts/wine-shim'
  }
}

console.log(`[dist] target=${target.platform} archs=${opts.archs.join(',')} out=${opts.out} fuses=${opts.unfused ? 'UNFUSED (test build, do not ship)' : 'release'} defaultServer=${server || '(none)'} wine=${wine}`)
if (opts.print) {
  console.log(`[dist] electron-builder ${builderArgs.join(' ')}`)
  process.exit(0)
}

try {
  ensureNative({ platform: target.platform, archs: opts.archs })
} catch (err) {
  fail(err.message)
}
if (!opts.skipBuild) run('build', bin('electron-vite'), ['build'], env)
else if (!fs.existsSync(path.join(ROOT, 'out', 'main', 'index.js'))) fail('--skip-build: ./out/main/index.js does not exist')
// THIRD-PARTY-NOTICES.txt is shipped in <resources>/docs: regenerate it from this very build
run('notices', process.execPath, [path.join(ROOT, 'scripts', 'make-notices.mjs')], env)
run('package', bin('electron-builder'), builderArgs, env)

const outDir = path.resolve(ROOT, opts.out)
const artifacts = fs.existsSync(outDir)
  ? fs.readdirSync(outDir).filter((f) => /\.(AppImage|deb|exe|dmg|zip)$/.test(f)).map((f) => `${f} (${(fs.statSync(path.join(outDir, f)).size / 1048576).toFixed(1)} MiB)`)
  : []
console.log(`[dist] done: ${opts.out}/ ${artifacts.length > 0 ? artifacts.join(', ') : '(unpacked directory only)'}`)
