// Writes THIRD-PARTY-NOTICES.txt: the licences of every third-party package that ends up inside
// the GalmaDesk application. The list is derived from the build itself, not maintained by hand:
//   - bundled JavaScript: the packages named in the source maps of ./out (main, preload, renderer);
//   - packages shipped as files: package.json "dependencies" and everything they depend on,
//     plus the installed koffi binary packages (@koromix/koffi-*).
// Run after `electron-vite build` (scripts/dist.mjs does it for every package build):
//   node scripts/make-notices.mjs [--check]     --check: exit 1 if the file on disk is out of date
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const OUT_FILE = path.join(ROOT, 'THIRD-PARTY-NOTICES.txt')
const NM = path.join(ROOT, 'node_modules')
// build-time only pieces of runtime packages that electron-builder.yml leaves out of the package
const NOT_SHIPPED = new Set(['node-addon-api'])

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else out.push(p)
  }
  return out
}

/** Package names found in the "sources" of the build's source maps. */
function bundledPackages() {
  const maps = walk(path.join(ROOT, 'out')).filter((f) => f.endsWith('.map'))
  if (maps.length === 0) throw new Error('no source maps in ./out: run "electron-vite build" first')
  const names = new Set()
  for (const file of maps) {
    for (const source of JSON.parse(fs.readFileSync(file, 'utf8')).sources ?? []) {
      const s = String(source).split('\\').join('/')
      const i = s.lastIndexOf('node_modules/')
      if (i === -1) continue
      const parts = s.slice(i + 'node_modules/'.length).split('/')
      names.add(parts[0].startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0])
    }
  }
  return names
}

function readPkg(name) {
  try {
    return JSON.parse(fs.readFileSync(path.join(NM, ...name.split('/'), 'package.json'), 'utf8'))
  } catch {
    return null
  }
}

/** package.json "dependencies" and their transitive (installed) dependencies. */
function shippedPackages() {
  const names = new Set()
  const queue = Object.keys(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).dependencies ?? {})
  while (queue.length > 0) {
    const name = queue.pop()
    if (names.has(name) || NOT_SHIPPED.has(name)) continue
    const pkg = readPkg(name)
    if (!pkg) continue // optional dependency of another platform
    names.add(name)
    queue.push(...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.optionalDependencies ?? {}))
  }
  return names
}

function licenceText(name) {
  const dir = path.join(NM, ...name.split('/'))
  const file = fs.readdirSync(dir).find((f) => /^(licen[cs]e|copying)(\.|-|$)/i.test(f))
  return file ? fs.readFileSync(path.join(dir, file), 'utf8').replace(/\r\n/g, '\n').trim() : null
}

function repoUrl(pkg) {
  const r = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url
  return (r ?? pkg.homepage ?? '').replace(/^git\+/, '').replace(/\.git$/, '')
}

const names = [...new Set([...bundledPackages(), ...shippedPackages()])].sort()
// the koffi binary packages carry no licence file of their own: they are builds of koffi
const koffiBinary = (n) => n.startsWith('@koromix/koffi-')
const lines = [
  'GalmaDesk - third-party notices',
  '================================',
  '',
  'GalmaDesk includes the open-source software listed below. This file is generated from the build',
  '(scripts/make-notices.mjs); do not edit it by hand.',
  '',
  'GalmaDesk runs on Electron, which contains Chromium and Node.js. Their licences are installed next',
  'to the application executable as LICENSE.electron.txt and LICENSES.chromium.html.',
  '',
  `Packages (${names.filter((n) => !koffiBinary(n)).length}):`,
  ''
]
const sections = []
for (const name of names) {
  const pkg = readPkg(name)
  if (!pkg) throw new Error(`${name} is used by the build but not installed in node_modules`)
  if (koffiBinary(name)) continue
  const licence = typeof pkg.license === 'string' ? pkg.license : (pkg.license?.type ?? 'see package')
  lines.push(`  ${name} ${pkg.version} - ${licence}`)
  const text = licenceText(name)
  sections.push(
    '',
    '-'.repeat(80),
    `${name} ${pkg.version}`,
    `Licence: ${licence}`,
    ...(repoUrl(pkg) ? [`Source: ${repoUrl(pkg)}`] : []),
    ...(name === 'koffi' ? ['Shipped with its prebuilt binary for the target platform (package @koromix/koffi-<os>-<arch>).'] : []),
    '-'.repeat(80),
    '',
    text ?? `(The package contains no separate licence file; it declares the licence "${licence}" in its package.json.)`
  )
}
const content = `${[...lines, ...sections].join('\n')}\n`

if (process.argv.includes('--check')) {
  const current = fs.existsSync(OUT_FILE) ? fs.readFileSync(OUT_FILE, 'utf8') : ''
  if (current !== content) {
    console.error('[notices] THIRD-PARTY-NOTICES.txt is out of date: run "npm run build && node scripts/make-notices.mjs"')
    process.exit(1)
  }
  console.log(`[notices] up to date (${names.length} packages)`)
} else {
  fs.writeFileSync(OUT_FILE, content)
  console.log(`[notices] wrote THIRD-PARTY-NOTICES.txt (${names.filter((n) => !koffiBinary(n)).length} packages, ${(content.length / 1024).toFixed(0)} KiB)`)
}
