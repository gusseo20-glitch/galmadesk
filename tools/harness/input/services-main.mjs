// Electron MAIN process of the platform-services harness (see services.mjs): creates the six M4 services
// with the REAL Electron modules and a minimal fake of the other modules, then checks each of them.
// Prints one line per check: `@@{"name":…,"pass":…,"detail":…}` and finally `@@{"done":true}`.
import { app, BrowserWindow } from 'electron'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const out = (o) => process.stdout.write('@@' + JSON.stringify(o) + '\n')
const check = (name, pass, detail) => out({ name, pass: !!pass, detail })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const mouse = () => {
  const m = /x:(-?\d+) y:(-?\d+)/.exec(execFileSync('xdotool', ['getmouselocation'], { encoding: 'utf8' }))
  return { x: +m[1], y: +m[2] }
}

function emitter() {
  const map = new Map()
  return {
    on: (e, fn) => { (map.get(e) ?? map.set(e, new Set()).get(e)).add(fn); return () => map.get(e)?.delete(fn) },
    once: () => () => {}, off: () => {},
    emit: (e, ...args) => { for (const fn of [...(map.get(e) ?? [])]) fn(...args) }
  }
}

app.on('window-all-closed', () => {})
app.whenReady().then(async () => {
  const lib = await import(pathToFileURL(process.env.GD_SERVICES_BUNDLE).href)
  const work = process.env.GD_SERVICES_WORK
  const sessions = new Map()
  const sessionEvents = emitter()
  const windowEvents = emitter()
  const sent = []
  const logs = []
  const log = { debug() {}, info: (m, meta) => logs.push(['info', m, meta]), warn: (m, meta) => logs.push(['warn', m, meta]), error: (m, meta) => logs.push(['error', m, meta]), child: () => log }
  const win = { bounds: [], focused: false }
  const ctx = {
    env: {
      platform: 'linux', appVersion: '0', isPackaged: false, e2e: false, userDataDir: path.join(work, 'user'), logsDir: path.join(work, 'logs'),
      downloadsDir: path.join(work, 'Downloads', 'GalmaDesk'), hostname: 'harness', serverUrlOverride: null, buildDefaultServer: '', languageOverride: null,
      inputBackend: process.env.GD_BACKEND || 'auto', devServerUrl: null, sessionType: 'x11', startHidden: false
    },
    log,
    notifier: { show: (n) => sent.push(['notify', n]) },
    sessions: { ...sessionEvents, get: (id) => sessions.get(id) ?? null, list: () => [...sessions.values()] },
    windows: { ...windowEvents, visibleBounds: () => win.bounds, anyFocused: () => win.focused, isFocused: () => true, send: (target, channel, arg) => { sent.push([target, channel, arg]); return true }, infoOf: () => null }
  }
  const handle = lib.createPlatformServices(ctx)
  Object.assign(ctx, handle.services)
  handle.start()
  const session = { sessionId: 'h1', role: 'host', phase: 'connected', peer: { id: '123456789', alias: null, name: null, platform: 'linux', appVersion: null, fingerprint: null }, trust: 'known', mode: 'interactive', permissions: { control: true, clipboard: true, files: true }, connectedAt: Date.now() }

  try {
    // capability + displays
    const capability = ctx.capability.get()
    check('capability: X11 host with an injector', capability.hosting === 'ok' && capability.screenCapture === 'granted' && capability.inputControl === 'granted', capability)
    check('input capabilities include "input"', ctx.input.capabilities().includes('input'), ctx.input.capabilities())
    const displays = ctx.displays.list()
    check('displays: one primary 1920x1080 display', displays.length === 1 && displays[0].primary && displays[0].width === 1920 && displays[0].height === 1080, displays)
    sessions.set('h1', session)
    sessionEvents.emit('connected', session)
    sessionEvents.emit('changed', [session])
    check('displays.current is the primary display', ctx.displays.current('h1') === displays[0].id, ctx.displays.current('h1'))
    const source = await ctx.displays.captureSource('h1')
    check('captureSource returns a screen source of desktopCapturer', !!source && source.id.startsWith('screen:'), source && { id: source.id, display_id: source.display_id })
    check('power: display sleep is blocked during the session', ctx.power.blocking === true)

    // input through the whole pipeline
    const d = displays[0].id
    ctx.input.handle('h1', [{ t: 'm', d, x: 0.25, y: 0.75 }])
    await sleep(80)
    const at = mouse()
    check('input: (0.25, 0.75) of the display lands on root pixel (480, 810)', at.x === 480 && at.y === 810, at)
    ctx.input.handle('h1', [{ t: 'm', d, x: 1, y: 1 }])
    await sleep(80)
    const corner = mouse()
    check('input: (1, 1) lands on the last pixel (1919, 1079)', corner.x === 1919 && corner.y === 1079, corner)
    ctx.input.handle('h1', [{ t: 'm', d: 'other', x: 0, y: 0 }])
    await sleep(80)
    check('input: a message for another display is dropped', mouse().x === 1919, mouse())

    // own-window guard with a real window
    const window = new BrowserWindow({ x: 200, y: 200, width: 300, height: 200, show: true })
    await sleep(400)
    win.bounds = [window.getBounds()]
    const b = win.bounds[0]
    ctx.input.handle('h1', [{ t: 'm', d, x: (b.x + b.width / 2) / 1920, y: (b.y + b.height / 2) / 1080 }])
    await sleep(80)
    check('guard: a pointer event inside a visible app window is dropped', mouse().x === 1919 && mouse().y === 1079, { bounds: b, mouse: mouse() })
    ctx.input.handle('h1', [{ t: 'm', d, x: (b.x + b.width + 50) / 1920, y: 0.5 }])
    await sleep(80)
    check('guard: a pointer event next to the window passes', mouse().x === b.x + b.width + 50, mouse())
    win.bounds = []
    window.destroy()

    // held keys are released when control is revoked
    ctx.input.handle('h1', [{ t: 'k', code: 'ShiftLeft', down: true, mods: 1 }])
    const heldBefore = handle.services.input.pipeline.held('h1')
    const revoked = { ...session, permissions: { ...session.permissions, control: false } }
    sessions.set('h1', revoked)
    sessionEvents.emit('permissions', revoked)
    const heldAfter = handle.services.input.pipeline.held('h1')
    check('input: held keys are released when control is revoked', heldBefore.keys.length === 1 && heldAfter.keys.length === 0, { heldBefore, heldAfter })
    sessions.set('h1', session)
    sessionEvents.emit('permissions', session)

    // clipboard (asynchronous API of Electron 45)
    await ctx.clipboard.writeText('harness baseline')
    check('clipboard: writeText / readText round trip', (await ctx.clipboard.readText()) === 'harness baseline')
    await sleep(900)
    const before = sent.filter((s) => s[2]?.cmd === 'clipboard').length // 'harness baseline' was a local change too
    await ctx.clipboard.writeText('copied on the host ñ€😀')
    await sleep(1600)
    const commands = sent.filter((s) => s[2]?.cmd === 'clipboard').slice(before)
    check('clipboard: a local change is sent once to the host window', commands.length === 1 && commands[0][2].text === 'copied on the host ñ€😀' && commands[0][0].role === 'host', { before, count: commands.length })
    ctx.clipboard.applyRemote('h1', 'from the viewer')
    await sleep(1600)
    check('clipboard: remote text is applied and not echoed', (await ctx.clipboard.readText()) === 'from the viewer' && sent.filter((s) => s[2]?.cmd === 'clipboard').length === before + 1)

    // files
    const data = Buffer.from('harness file contents')
    const open = await ctx.files.openWrite('h1', { id: 1, name: '../incoming.txt', size: data.length })
    const wrote = await ctx.files.write('h1', { id: 1, data })
    const closed = await ctx.files.closeWrite('h1', { id: 1, sha256: createHash('sha256').update(data).digest('base64url') })
    const target = path.join(ctx.env.downloadsDir, 'incoming.txt')
    check('files: a transfer is written to Downloads/GalmaDesk and verified', open.ok && wrote.ok && closed.ok && closed.name === 'incoming.txt' && fs.readFileSync(target, 'utf8') === data.toString(), { open, wrote, closed })
    const listing = await ctx.files.list('h1', ctx.env.downloadsDir)
    check('files: listing shows the received file', listing.ok && listing.entries.length === 1 && listing.entries[0].name === 'incoming.txt', listing)

    // end
    sessionEvents.emit('ended', session, { kind: 'ended', reason: 'hangup', by: 'local' })
    sessions.delete('h1')
    sessionEvents.emit('changed', [])
    check('power: released when the session ends', ctx.power.blocking === false)
    const position = mouse()
    ctx.input.handle('h1', [{ t: 'm', d, x: 0, y: 0 }])
    await sleep(80)
    check('input: nothing is injected after the session ended', mouse().x === position.x && mouse().y === position.y, mouse())
    ctx.input.dispose()
    check('no warnings or errors were logged', logs.filter((l) => l[0] !== 'info').length === 0, logs.filter((l) => l[0] !== 'info'))
    out({ backend: logs.find((l) => l[1] === 'input backend loaded')?.[2]?.backend ?? null, electron: process.versions.electron })
  } catch (error) {
    check('harness ran to the end', false, String(error && error.stack || error))
  }
  out({ done: true })
  app.exit(0)
}).catch((error) => { console.error(error); app.exit(1) })
