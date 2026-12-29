/**
 * IPC handlers of M4 main-platform (the M4 rows of ARCHITECTURE.md 5.2).
 *
 * Every handler takes the session from `caller.sessionId` (never from an argument); a window without
 * a session gets the refusal value of its channel. Role and argument schema were already checked by
 * the typed layer. Expected failures are result values; nothing here throws.
 */
import type { FsErrorCode } from '@shared/protocol'
import { grantFile } from '../services/platform-services'
import type { MainContext } from '../services/types'

const IO_ERROR = { ok: false, error: 'io-error' } as const

export function registerPlatformIpc(ctx: MainContext): void {
  const { ipc } = ctx
  const log = ctx.log.child('ipc:platform')
  const report = (channel: string, error: unknown): void => log.error('handler failed', { channel, error: error instanceof Error ? error.message : String(error) })

  // ── main window ──
  ipc.handle('system:openOsPermission', (_caller, args) => {
    ctx.capability.openOsSettings(args.permission)
  })

  // ── host engine ──
  ipc.handle('host:selectDisplay', (caller, args) => {
    const sessionId = caller.sessionId
    if (sessionId === null) return { ok: false }
    const session = ctx.sessions.get(sessionId)
    if (!session || session.role !== 'host') return { ok: false }
    if (!ctx.displays.select(sessionId, args.id)) return { ok: false }
    return { ok: true, displays: ctx.displays.list(), current: ctx.displays.current(sessionId) }
  })

  ipc.on('host:input', (caller, messages) => {
    if (caller.sessionId === null) return
    try {
      ctx.input.handle(caller.sessionId, messages)
    } catch (error) {
      report('host:input', error)
    }
  })

  ipc.on('host:action', (caller, args) => {
    if (caller.sessionId === null) return
    try {
      ctx.input.action(caller.sessionId, args.name)
    } catch (error) {
      report('host:action', error)
    }
  })

  ipc.handle('files:list', async (caller, args) => {
    if (caller.sessionId === null) return { ok: false, error: 'not-permitted' satisfies FsErrorCode }
    try {
      return await ctx.files.list(caller.sessionId, args.path)
    } catch (error) {
      report('files:list', error)
      return IO_ERROR
    }
  })

  // ── viewer window ──
  ipc.handle('files:pick', async (caller) => {
    if (caller.sessionId === null) return []
    try {
      return await ctx.files.pick(caller.sessionId)
    } catch (error) {
      report('files:pick', error)
      return []
    }
  })

  ipc.handle('files:showInFolder', (caller, args) => {
    if (caller.sessionId !== null) ctx.files.showInFolder(caller.sessionId, args.id)
  })

  ipc.on('files:grant', (caller, args) => {
    if (caller.sessionId === null || caller.role !== 'viewer') return
    grantFile(ctx.files, caller.sessionId, args.path).catch((error: unknown) => report('files:grant', error))
  })

  // ── viewer window and host engine ──
  ipc.handle('files:openRead', async (caller, args) => {
    if (caller.sessionId === null) return { ok: false, error: 'access-denied' satisfies FsErrorCode }
    try {
      return await ctx.files.openRead(caller.sessionId, args)
    } catch (error) {
      report('files:openRead', error)
      return IO_ERROR
    }
  })

  ipc.handle('files:read', async (caller, args) => {
    if (caller.sessionId === null) return IO_ERROR
    try {
      return await ctx.files.read(caller.sessionId, args)
    } catch (error) {
      report('files:read', error)
      return IO_ERROR
    }
  })

  ipc.handle('files:closeRead', async (caller, args) => {
    if (caller.sessionId === null) return IO_ERROR
    try {
      return await ctx.files.closeRead(caller.sessionId, args.id)
    } catch (error) {
      report('files:closeRead', error)
      return IO_ERROR
    }
  })

  ipc.handle('files:openWrite', async (caller, args) => {
    if (caller.sessionId === null) return { ok: false, reason: 'not-permitted' }
    try {
      return await ctx.files.openWrite(caller.sessionId, args)
    } catch (error) {
      report('files:openWrite', error)
      return { ok: false, reason: 'io-error' }
    }
  })

  ipc.handle('files:write', async (caller, args) => {
    if (caller.sessionId === null) return IO_ERROR
    try {
      return await ctx.files.write(caller.sessionId, args)
    } catch (error) {
      report('files:write', error)
      return IO_ERROR
    }
  })

  ipc.handle('files:closeWrite', async (caller, args) => {
    if (caller.sessionId === null) return IO_ERROR
    try {
      return await ctx.files.closeWrite(caller.sessionId, args)
    } catch (error) {
      report('files:closeWrite', error)
      return IO_ERROR
    }
  })

  ipc.on('files:abort', (caller, args) => {
    if (caller.sessionId === null) return
    try {
      ctx.files.abort(caller.sessionId, args.id)
    } catch (error) {
      report('files:abort', error)
    }
  })

  ipc.on('session:clipboard', (caller, clipboard) => {
    if (caller.sessionId === null) return
    try {
      ctx.clipboard.applyRemote(caller.sessionId, clipboard.text)
    } catch (error) {
      report('session:clipboard', error)
    }
  })
}
