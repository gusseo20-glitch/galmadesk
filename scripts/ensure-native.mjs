// Makes sure the prebuilt native binaries for a TARGET platform are present in node_modules.
//
// Why: koffi ships its .node binary in one optional package per platform
// (@koromix/koffi-<os>-<arch>) and npm only installs the one matching the machine it runs on.
// A Windows or macOS package cross-built on Linux would therefore contain no koffi binary.
// (@jitsi/robotjs is different: it ships every platform's prebuild inside the package.)
//
// What it does, for each requested <os>-<arch>:
//   1. reads the exact version, tarball URL and sha512 from package-lock.json (nothing is guessed);
//   2. if node_modules/@koromix/koffi-<os>-<arch> is missing or has another version, downloads that
//      tarball with `npm pack` (so the npm cache, registry and proxy settings apply), checks the
//      sha512 against the lockfile and unpacks it in place. node_modules is not re-resolved, so the
//      packages of the build machine stay untouched. `npm ci` removes the extra package again.
//   3. checks that a koffi .node file and the robotjs prebuild for the target really exist.
//
// Usage: node scripts/ensure-native.mjs <platform> <arch>[,<arch>...] [--check]
//   platform: linux | win32 | darwin        arch: x64 | arm64 | ia32
//   --check: never download, only verify (exit 1 when something is missing)
// Also exported: ensureNative({ platform, archs, check, root, log }).
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLATFORMS = ['linux', 'win32', 'darwin']
const ARCHS = ['x64', 'arm64', 'ia32']

/** Directory name of the robotjs prebuild for a target (macOS is one fat binary for both archs). */
export function robotjsPrebuildDir(platform, arch) {
  return platform === 'darwin' ? 'darwin-x64+arm64' : `${platform}-${arch}`
}

/** Name of the koffi binary package for a target. */
export function koffiPackageName(platform, arch) {
  return `@koromix/koffi-${platform}-${arch}`
}

function findNodeFiles(dir) {
  const found = []
  if (!fs.existsSync(dir)) return found
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name)
    if (entry.isDirectory()) found.push(...findNodeFiles(p))
    else if (entry.name.endsWith('.node')) found.push(p)
  }
  return found
}

function installedVersion(pkgDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')).version
  } catch {
    return null
  }
}

function fetchPackage({ name, version, integrity, pkgDir, root, log }) {
  const [algo, expected] = integrity.split('-', 2)
  if (algo !== 'sha512' || !expected) throw new Error(`${name}: unsupported integrity "${integrity}" in package-lock.json`)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'galmadesk-native-'))
  try {
    log(`fetching ${name}@${version}`)
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
    execFileSync(npm, ['pack', `${name}@${version}`, '--pack-destination', tmp, '--silent'], {
      cwd: root,
      stdio: ['ignore', 'ignore', 'inherit'],
      shell: process.platform === 'win32'
    })
    const tgz = fs.readdirSync(tmp).find((f) => f.endsWith('.tgz'))
    if (!tgz) throw new Error(`${name}: npm pack produced no tarball`)
    const tgzPath = path.join(tmp, tgz)
    const actual = createHash('sha512').update(fs.readFileSync(tgzPath)).digest('base64')
    if (actual !== expected) {
      throw new Error(`${name}@${version}: sha512 of the downloaded tarball does not match package-lock.json`)
    }
    fs.rmSync(pkgDir, { recursive: true, force: true })
    fs.mkdirSync(pkgDir, { recursive: true })
    // npm tarballs keep everything under "package/"
    execFileSync('tar', ['-xzf', tgzPath, '-C', pkgDir, '--strip-components=1'], { stdio: 'inherit' })
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

/**
 * @param {{ platform: string, archs: string[], check?: boolean, root?: string, log?: (m: string) => void }} o
 * @returns {{ target: string, koffi: string[], robotjs: string }[]} the binaries found per target
 */
export function ensureNative({ platform, archs, check = false, root = ROOT, log = (m) => console.log(`[ensure-native] ${m}`) }) {
  if (!PLATFORMS.includes(platform)) throw new Error(`unknown platform "${platform}" (expected ${PLATFORMS.join(' | ')})`)
  for (const arch of archs) if (!ARCHS.includes(arch)) throw new Error(`unknown arch "${arch}" (expected ${ARCHS.join(' | ')})`)
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'))
  const result = []
  for (const arch of archs) {
    const name = koffiPackageName(platform, arch)
    const entry = lock.packages?.[`node_modules/${name}`]
    if (!entry) throw new Error(`${name} is not in package-lock.json: koffi has no prebuilt binary for ${platform}-${arch}`)
    const pkgDir = path.join(root, 'node_modules', ...name.split('/'))
    if (installedVersion(pkgDir) !== entry.version) {
      if (check) throw new Error(`${name}@${entry.version} is not installed (run: node scripts/ensure-native.mjs ${platform} ${arch})`)
      fetchPackage({ name, version: entry.version, integrity: entry.integrity, pkgDir, root, log })
    }
    const koffi = findNodeFiles(pkgDir)
    if (koffi.length === 0) throw new Error(`${name}: no .node binary inside ${pkgDir}`)
    const robotjs = path.join(root, 'node_modules', '@jitsi', 'robotjs', 'prebuilds', robotjsPrebuildDir(platform, arch), '@jitsi+robotjs.node')
    if (!fs.existsSync(robotjs)) throw new Error(`@jitsi/robotjs has no prebuild for ${platform}-${arch} (${robotjs})`)
    log(`${platform}-${arch}: ${name}@${entry.version} ok (${koffi.map((f) => path.relative(pkgDir, f)).join(', ')}), robotjs prebuild ok`)
    result.push({ target: `${platform}-${arch}`, koffi, robotjs })
  }
  return result
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2)
  const check = args.includes('--check')
  const [platform, archList] = args.filter((a) => !a.startsWith('--'))
  if (!platform || !archList) {
    console.error('usage: node scripts/ensure-native.mjs <linux|win32|darwin> <arch>[,<arch>...] [--check]')
    process.exit(2)
  }
  try {
    ensureNative({ platform, archs: archList.split(','), check })
  } catch (err) {
    console.error(`[ensure-native] ${err.message}`)
    process.exit(1)
  }
}
