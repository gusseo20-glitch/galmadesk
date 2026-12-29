// Loads the packaged native input modules exactly as the app would, and makes one harmless call
// into the OS through each of them. Prints one JSON line and exits 0 (all good) or 1.
//
// It must run INSIDE the packaged Electron runtime (same ABI, same asar redirection), as plain Node:
//
//   ELECTRON_RUN_AS_NODE=1 <packaged executable> scripts/native-selftest.cjs <resources dir> [<result file>]
//
// (scripts/run-native-selftest.mjs does exactly that and prints a readable summary.) The JSON is
// also written to <result file> when given: a Windows GUI executable does not always have a usable
// stdout.
//
// That only works on an UNFUSED build (`npm run pack:e2e`, output in release-e2e/): release builds
// ignore ELECTRON_RUN_AS_NODE by design. <resources dir> is the folder that holds app.asar, e.g.
// release-e2e/linux-unpacked/resources, release-e2e/win-unpacked/resources,
// release-e2e/mac-arm64/GalmaDesk.app/Contents/Resources.
//
// What it calls:
//   linux   koffi -> libX11 XOpenDisplay + XQueryPointer, libXtst XTestQueryExtension (needs DISPLAY)
//   win32   koffi -> user32 GetCursorPos + SendInput with zero events (injects nothing)
//   darwin  koffi -> CoreGraphics CGEventCreate + CGEventGetLocation (needs no permission)
//   all     @jitsi/robotjs getMousePos + getScreenSize
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')

const resources = path.resolve(process.argv[2] || '')
const report = { ok: false, platform: process.platform, arch: process.arch, electron: process.versions.electron || null, node: process.versions.node, checks: {} }

function check(name, fn) {
  try {
    report.checks[name] = { ok: true, ...fn() }
  } catch (err) {
    report.checks[name] = { ok: false, error: String((err && err.message) || err) }
  }
}

if (!process.versions.electron) {
  report.error = 'not running inside Electron (use ELECTRON_RUN_AS_NODE=1 <packaged executable> ...)'
} else if (!fs.existsSync(path.join(resources, 'app.asar'))) {
  report.error = `no app.asar in ${resources}`
} else {
  // resolve from inside app.asar, like the app's own main process does
  const appRequire = createRequire(path.join(resources, 'app.asar', 'package.json'))
  let koffi = null

  check('koffi-load', () => {
    koffi = appRequire('koffi')
    return { version: koffi.version, resolved: appRequire.resolve('koffi') }
  })

  if (koffi && process.platform === 'linux') {
    check('koffi-x11', () => {
      const x11 = koffi.load('libX11.so.6')
      const xtst = koffi.load('libXtst.so.6')
      const XOpenDisplay = x11.func('void *XOpenDisplay(const char *name)')
      const XDefaultRootWindow = x11.func('unsigned long XDefaultRootWindow(void *dpy)')
      const XQueryPointer = x11.func(
        'int XQueryPointer(void *dpy, unsigned long w, _Out_ unsigned long *root, _Out_ unsigned long *child, _Out_ int *rx, _Out_ int *ry, _Out_ int *wx, _Out_ int *wy, _Out_ unsigned int *mask)'
      )
      const XCloseDisplay = x11.func('int XCloseDisplay(void *dpy)')
      const XTestQueryExtension = xtst.func('int XTestQueryExtension(void *dpy, _Out_ int *ev, _Out_ int *err, _Out_ int *major, _Out_ int *minor)')
      const dpy = XOpenDisplay(null)
      if (!dpy) throw new Error(`XOpenDisplay failed (DISPLAY=${process.env.DISPLAY || ''})`)
      const o = { root: [0], child: [0], rx: [0], ry: [0], wx: [0], wy: [0], mask: [0], ev: [0], err: [0], major: [0], minor: [0] }
      XQueryPointer(dpy, XDefaultRootWindow(dpy), o.root, o.child, o.rx, o.ry, o.wx, o.wy, o.mask)
      const xtest = XTestQueryExtension(dpy, o.ev, o.err, o.major, o.minor)
      XCloseDisplay(dpy)
      if (!xtest) throw new Error('the X server has no XTEST extension')
      return { pointer: [o.rx[0], o.ry[0]], xtest: `${o.major[0]}.${o.minor[0]}` }
    })
  }

  if (koffi && process.platform === 'win32') {
    check('koffi-user32', () => {
      const user32 = koffi.load('user32.dll')
      const POINT = koffi.struct('POINT', { x: 'long', y: 'long' })
      const GetCursorPos = user32.func('bool __stdcall GetCursorPos(_Out_ POINT *p)')
      // cInputs = 0: nothing is injected, the call only has to resolve and return 0
      const SendInput = user32.func('unsigned int __stdcall SendInput(unsigned int cInputs, void *pInputs, int cbSize)')
      const GetSystemMetrics = user32.func('int __stdcall GetSystemMetrics(int index)')
      const p = {}
      const gotCursor = GetCursorPos(p)
      const sent = SendInput(0, null, 40)
      return { getCursorPos: gotCursor, cursor: [p.x, p.y], sendInputZeroEvents: sent, virtualScreen: [GetSystemMetrics(78), GetSystemMetrics(79)], point: koffi.sizeof(POINT) }
    })
  }

  if (koffi && process.platform === 'darwin') {
    check('koffi-coregraphics', () => {
      const cg = koffi.load('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics')
      const cf = koffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation')
      const CGPoint = koffi.struct('CGPoint', { x: 'double', y: 'double' })
      const CGEventCreate = cg.func('void *CGEventCreate(void *source)')
      const CGEventGetLocation = cg.func('CGPoint CGEventGetLocation(void *event)')
      const CFRelease = cf.func('void CFRelease(void *obj)')
      const ev = CGEventCreate(null)
      if (!ev) throw new Error('CGEventCreate returned NULL')
      const loc = CGEventGetLocation(ev)
      CFRelease(ev)
      return { pointer: [loc.x, loc.y], point: koffi.sizeof(CGPoint) }
    })
  }

  check('robotjs-load', () => {
    const robot = appRequire('@jitsi/robotjs')
    const pos = robot.getMousePos()
    const size = robot.getScreenSize()
    return { resolved: appRequire.resolve('@jitsi/robotjs'), pointer: [pos.x, pos.y], screen: [size.width, size.height] }
  })

  // where the binaries were really loaded from (must be app.asar.unpacked)
  if (process.platform === 'linux') {
    check('loaded-from-unpacked', () => {
      const maps = fs.readFileSync('/proc/self/maps', 'utf8')
      const libs = [...new Set(maps.split('\n').map((l) => l.slice(l.indexOf('/'))).filter((l) => l.endsWith('.node')))]
      const outside = libs.filter((l) => !l.includes(`app.asar.unpacked${path.sep}node_modules`))
      if (libs.length < 2) throw new Error(`expected 2 mapped .node files, found ${libs.length}`)
      if (outside.length > 0) throw new Error(`native binary loaded from outside app.asar.unpacked: ${outside.join(', ')}`)
      return { binaries: libs.map((l) => l.slice(l.indexOf('app.asar.unpacked'))) }
    })
  }

  const results = Object.values(report.checks)
  report.ok = results.length > 0 && results.every((c) => c.ok)
}

const json = JSON.stringify(report)
if (process.argv[3]) fs.writeFileSync(path.resolve(process.argv[3]), json)
try {
  console.log(json)
} catch {
  // no usable stdout (seen with a GUI-subsystem executable under Wine): the result file has it
}
process.exitCode = report.ok ? 0 : 1
