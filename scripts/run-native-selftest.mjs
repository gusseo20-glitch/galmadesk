// Runs scripts/native-selftest.cjs inside a packaged, UNFUSED GalmaDesk build and relays its result.
//
//   node scripts/run-native-selftest.mjs [<unpacked app dir>]
//
// Without an argument it looks in release-e2e/ for the build of this machine (made by
// `npm run pack:e2e`): linux-unpacked, win-unpacked, mac-<arch>/GalmaDesk.app (also mac/).
// Exit code 0 = both native modules loaded from app.asar.unpacked and answered an OS call.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function locate(dir) {
  const candidates =
    process.platform === 'darwin'
      ? [dir, path.join(dir, 'GalmaDesk.app')].map((app) => ({ exe: path.join(app, 'Contents', 'MacOS', 'GalmaDesk'), resources: path.join(app, 'Contents', 'Resources') }))
      : [{ exe: path.join(dir, process.platform === 'win32' ? 'GalmaDesk.exe' : 'galmadesk'), resources: path.join(dir, 'resources') }]
  return candidates.find((c) => fs.existsSync(c.exe)) ?? null
}

const defaults = {
  linux: ['release-e2e/linux-unpacked'],
  win32: ['release-e2e/win-unpacked'],
  darwin: [`release-e2e/mac-${process.arch}`, 'release-e2e/mac']
}[process.platform] ?? []
const dirs = process.argv[2] ? [path.resolve(process.argv[2])] : defaults.map((d) => path.join(ROOT, d))
const found = dirs.map(locate).find(Boolean)
if (!found) {
  console.error(`[native-selftest] no packaged app found in: ${dirs.join(', ')} (run "npm run pack:e2e" first)`)
  process.exit(2)
}

const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
delete env.NODE_OPTIONS
// the result travels through a file: a Windows GUI executable has no reliable stdout
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'galmadesk-selftest-'))
const resultFile = path.join(tmp, 'result.json')
const r = spawnSync(found.exe, [path.join(ROOT, 'scripts', 'native-selftest.cjs'), found.resources, resultFile], { env, encoding: 'utf8', timeout: 60_000 })
const line = fs.existsSync(resultFile) ? fs.readFileSync(resultFile, 'utf8') : (r.stdout ?? '').trim().split('\n').filter((l) => l.startsWith('{')).pop()
fs.rmSync(tmp, { recursive: true, force: true })
if (r.stderr) process.stderr.write(r.stderr)
if (!line) {
  console.error(`[native-selftest] no result from ${found.exe} (exit ${r.status ?? r.signal ?? r.error?.message}).`)
  console.error('[native-selftest] A release build ignores ELECTRON_RUN_AS_NODE on purpose: use the unfused build in release-e2e/.')
  process.exit(1)
}
const report = JSON.parse(line)
for (const [name, c] of Object.entries(report.checks ?? {})) {
  const { ok, error, ...rest } = c
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} ${ok ? JSON.stringify(rest) : error}`)
}
console.log(`[native-selftest] ${report.ok ? 'PASS' : 'FAIL'} ${report.platform}-${report.arch} electron=${report.electron}${report.error ? ` error=${report.error}` : ''}`)
process.exit(report.ok && r.status === 0 ? 0 : 1)
