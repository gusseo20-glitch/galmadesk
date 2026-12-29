// electron-builder "afterPack" hook: refuses to continue when the packaged tree is not what we ship.
// It runs for every platform/arch right after the files are copied (before fuses and signing).
//
// Checks, inside <resources>/app.asar.unpacked/node_modules:
//   - the koffi loader and exactly ONE koffi binary package, the one of the target (os + arch);
//   - the @jitsi/robotjs prebuild of the target, and no prebuild of another OS;
//   - no native binary (.node) hidden inside app.asar (it could not be dlopen'ed from there).
// and that app.asar holds the app entry points and none of the project sources, and that the
// user documents are in <resources>/docs.
//
// A plain CommonJS file on purpose: electron-builder require()s hooks.
'use strict'
const fs = require('node:fs')
const path = require('node:path')

function listFiles(dir, base = dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name)
    if (entry.isDirectory()) listFiles(p, base, out)
    else out.push(path.relative(base, p).split(path.sep).join('/'))
  }
  return out
}

function archName(arch) {
  // builder-util Arch enum: ia32 = 0, x64 = 1, armv7l = 2, arm64 = 3, universal = 4
  return { 0: 'ia32', 1: 'x64', 2: 'armv7l', 3: 'arm64', 4: 'universal' }[arch] ?? String(arch)
}

module.exports = async function afterPack(context) {
  const platform = context.electronPlatformName // 'linux' | 'win32' | 'darwin'
  const arch = archName(context.arch)
  const productFilename = context.packager.appInfo.productFilename
  const resources =
    platform === 'darwin'
      ? path.join(context.appOutDir, `${productFilename}.app`, 'Contents', 'Resources')
      : path.join(context.appOutDir, 'resources')
  const unpacked = path.join(resources, 'app.asar.unpacked')
  const problems = []

  const asarPath = path.join(resources, 'app.asar')
  if (!fs.existsSync(asarPath)) problems.push('resources/app.asar is missing')
  if (!fs.existsSync(unpacked)) problems.push('resources/app.asar.unpacked is missing')

  if (problems.length === 0) {
    const files = listFiles(unpacked)
    const nodeFiles = files.filter((f) => f.endsWith('.node'))

    // koffi: JS loader + the binary package of this target only
    if (!files.includes('node_modules/koffi/package.json')) problems.push('koffi loader is not unpacked')
    const koffiPkgs = [...new Set(files.map((f) => /^node_modules\/@koromix\/(koffi-[^/]+)\//.exec(f)?.[1]).filter(Boolean))]
    const wantKoffi = `koffi-${platform}-${arch}`
    if (!koffiPkgs.includes(wantKoffi)) problems.push(`@koromix/${wantKoffi} is missing (cross-build? run scripts/ensure-native.mjs first)`)
    for (const pkg of koffiPkgs) if (pkg !== wantKoffi) problems.push(`@koromix/${pkg} must not be shipped in a ${platform}-${arch} package`)
    if (!nodeFiles.some((f) => f.startsWith(`node_modules/@koromix/${wantKoffi}/`))) problems.push(`@koromix/${wantKoffi} holds no .node binary`)

    // robotjs: the prebuild of this target, nothing from another OS
    const wantRobot = platform === 'darwin' ? 'darwin-x64+arm64' : `${platform}-${arch}`
    const robotDirs = [...new Set(files.map((f) => /^node_modules\/@jitsi\/robotjs\/prebuilds\/([^/]+)\//.exec(f)?.[1]).filter(Boolean))]
    if (!robotDirs.includes(wantRobot)) problems.push(`@jitsi/robotjs prebuild ${wantRobot} is missing`)
    for (const dir of robotDirs) if (!dir.startsWith(`${platform}-`)) problems.push(`@jitsi/robotjs prebuild ${dir} must not be shipped in a ${platform} package`)

    // app.asar content
    // @electron/asar is electron-builder's own dependency: resolve it from there
    const asar = require(require.resolve('@electron/asar', { paths: [require.resolve('app-builder-lib/package.json')] }))
    const inAsar = asar.listPackage(asarPath, { isPack: false }).map((f) => f.split(path.sep).join('/'))
    const unpackedSet = new Set(files.map((f) => `/${f}`))
    for (const f of inAsar) if (f.endsWith('.node') && !unpackedSet.has(f)) problems.push(`native binary packed inside app.asar: ${f}`)
    for (const need of ['/package.json', '/out/main/index.js', '/out/preload/index.cjs', '/out/renderer/index.html']) {
      if (!inAsar.includes(need)) problems.push(`app.asar lacks ${need}`)
    }
    for (const f of inAsar) {
      if (/^\/(src|tests?|tools|docs|scripts|\.reference|\.github|docker|artifacts|release[^/]*)(\/|$)/.test(f)) {
        problems.push(`project file leaked into app.asar: ${f}`)
        break
      }
    }

    // documents opened from the app (extraResources -> <resources>/docs)
    const docsDir = path.join(resources, 'docs')
    const docs = fs.existsSync(docsDir) ? fs.readdirSync(docsDir) : []
    for (const need of ['GUIA-DE-USO.es.md', 'SEGURIDAD.es.md', 'CHANGELOG.md', 'THIRD-PARTY-NOTICES.txt']) {
      if (!docs.includes(need)) problems.push(`resources/docs/${need} is missing`)
    }
    // written by the server module; packaging must not fail while it does not exist yet
    if (!docs.includes('SELF-HOSTING.es.md')) console.warn('  • after-pack WARNING  resources/docs/SELF-HOSTING.es.md is missing (docs/SELF-HOSTING.es.md does not exist yet)')

    if (problems.length === 0) {
      console.log(`  • after-pack check ok  target=${platform}-${arch} koffi=@koromix/${wantKoffi} robotjs=${robotDirs.join(',')} native=${nodeFiles.length} asarEntries=${inAsar.length}`)
    }
  }

  if (problems.length > 0) {
    throw new Error(`after-pack check failed for ${platform}-${arch}:\n  - ${problems.join('\n  - ')}`)
  }
}
