/**
 * IPC channels owned by M2 main-core (ARCHITECTURE.md 5.2).
 */
import { app, clipboard, shell } from 'electron'
import { existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import type { AppInfo, OpenTarget } from '@shared/ipc'
import { parseDeviceId } from '@shared/protocol'
import type { CoreHandle } from '../services/core-services'
import type { MainContext } from '../services/types'

/** Bundled documents of `system:open` (ARCHITECTURE.md 6.7), relative to the documents root. */
const DOCUMENTS: Record<Exclude<OpenTarget, 'logs-folder' | 'downloads-folder'>, string> = {
  help: 'docs/GUIA-DE-USO.es.md',
  'self-hosting': 'docs/SELF-HOSTING.es.md',
  security: 'docs/SEGURIDAD.es.md',
  licenses: 'THIRD-PARTY-NOTICES.txt',
  changelog: 'CHANGELOG.md'
}

function openTargetPath(ctx: MainContext, target: OpenTarget): string {
  if (target === 'logs-folder') return ctx.env.logsDir
  if (target === 'downloads-folder') {
    mkdirSync(ctx.env.downloadsDir, { recursive: true })
    return ctx.env.downloadsDir
  }
  const relative = DOCUMENTS[target]
  // Packaged: M8 ships the documents flat in <resources>/docs/. Unpackaged: the repository.
  return ctx.env.isPackaged ? path.join(process.resourcesPath, 'docs', path.basename(relative)) : path.join(app.getAppPath(), relative)
}

export function registerCoreIpc(ctx: MainContext, core: CoreHandle): void {
  const { ipc } = ctx
  const log = ctx.log.child('ipc-core')

  ipc.handle('app:getInfo', (caller): AppInfo => ({
    name: app.getName(),
    version: ctx.env.appVersion,
    platform: ctx.env.platform,
    role: caller.role,
    isPackaged: ctx.env.isPackaged,
    e2e: ctx.env.e2e,
    appearance: ctx.appearance.current(),
    arch: process.arch,
    versions: { electron: process.versions.electron ?? '', chrome: process.versions.chrome ?? '', node: process.versions.node }
  }))

  ipc.handle('main:getInit', () => core.mainInit())

  ipc.handle('config:update', (_caller, patch) => {
    const result = ctx.config.update(patch)
    return result.ok ? { ok: true, config: ctx.config.getPublic() } : { ok: false, issues: result.issues }
  })

  ipc.handle('device:setIncomingPaused', (_caller, args) => ctx.sessions.setIncomingPaused(args.paused))

  const server = (): string | null => ctx.signaling.serverName
  ipc.handle('peers:update', (_caller, args) => {
    const name = server()
    if (name === null) return
    const patch: { alias?: string | null; favorite?: boolean } = {}
    if (args.alias !== undefined) patch.alias = args.alias
    if (args.favorite !== undefined) patch.favorite = args.favorite
    ctx.peers.update(name, args.id, patch)
  })
  ipc.handle('peers:remove', (_caller, args) => {
    const name = server()
    if (name !== null) ctx.peers.remove(name, args.id)
  })
  ipc.handle('peers:forgetKey', (_caller, args) => {
    const name = server()
    if (name !== null) ctx.peers.forgetPin(name, args.id)
  })

  ipc.handle('system:copyText', async (_caller, args) => {
    await clipboard.writeText(args.text)
  })
  ipc.handle('system:readDeviceIdFromClipboard', async () => {
    let text = ''
    try {
      text = await clipboard.readText()
    } catch {
      text = ''
    }
    // Only a well-formed device id ever reaches the renderer.
    return { id: text.length <= 32 ? parseDeviceId(text.trim()) : null }
  })

  ipc.handle('system:open', async (_caller, args) => {
    let target: string
    try {
      target = openTargetPath(ctx, args.target)
    } catch {
      return { ok: false }
    }
    const exists = existsSync(target)
    if (ctx.env.e2e) {
      log.info('system:open (not opened under E2E)', { target: args.target, exists })
      return { ok: exists }
    }
    if (!exists) return { ok: false }
    const error = await shell.openPath(target)
    return { ok: error === '' }
  })

  ipc.handle('indicator:setLayout', (caller, args) => {
    if (caller.sessionId !== null) ctx.windows.setIndicatorLayout(caller.sessionId, args.layout)
  })
}
