/**
 * IPC channels owned by M3 main-session (ARCHITECTURE.md 5.2).
 *
 * Every per-session channel acts on the session of the CALLING window (`caller.sessionId`), never
 * on an id taken from the arguments.
 */
import { createVerifier } from '@core/password-auth'
import { UnattendedCredentialsSchema } from '@shared/config'
import { UNATTENDED_PASSWORD_MIN } from '@shared/constants'
import type { SetUnattendedPasswordResult } from '@shared/ipc'
import type { SessionManagerHandle } from '../services/session/manager'
import type { MainContext } from '../services/types'

/** Length as a person counts it: code points of the NFKC form (the form the verifier is derived from). */
export function passwordLength(password: string): number {
  return [...password.normalize('NFKC')].length
}

/**
 * `security:setUnattendedPassword`: only the SRP verifier (salt, scrypt parameters, g^x) is kept;
 * the password itself is never stored or logged. `null` removes the verifier, which also switches
 * unattended access off.
 */
export async function setUnattendedPassword(ctx: Pick<MainContext, 'config'>, password: string | null, now: () => number = Date.now): Promise<SetUnattendedPasswordResult> {
  if (password === null) {
    ctx.config.setUnattended(null)
    return { ok: true, config: ctx.config.getPublic() }
  }
  if (passwordLength(password) < UNATTENDED_PASSWORD_MIN) return { ok: false, error: 'too-short' }
  const record = await createVerifier(password)
  ctx.config.setUnattended(UnattendedCredentialsSchema.parse({ salt: record.salt, verifier: record.verifier, kdf: record.kdf, changedAt: now() }))
  return { ok: true, config: ctx.config.getPublic() }
}

export function registerSessionIpc(ctx: MainContext, manager: SessionManagerHandle): void {
  const { ipc } = ctx
  const own = (caller: { sessionId: string | null }): string => {
    if (caller.sessionId === null) throw new Error('this window has no session')
    return caller.sessionId
  }
  const rtcRole = (caller: { role: string }): 'viewer' | 'host' => (caller.role === 'host' ? 'host' : 'viewer')

  // main window
  ipc.handle('connect:start', (_caller, args) => manager.connect(args))
  ipc.handle('server:test', (_caller, args) => ctx.signaling.probe(args.url))
  ipc.handle('server:reconnect', () => ctx.signaling.reconnectNow())
  ipc.handle('security:setUnattendedPassword', (_caller, args) => setUnattendedPassword(ctx, args.password))

  // main window and indicator
  ipc.handle('sessions:end', (caller, args) => {
    // An indicator may only end its own session.
    if (caller.role === 'indicator' && caller.sessionId !== args.sessionId) return
    manager.end(args.sessionId)
  })

  // indicator
  ipc.handle('indicator:getInit', (caller) => manager.indicatorInit(own(caller)))
  ipc.handle('sessions:setPermissions', (caller, args) => {
    if (caller.sessionId !== args.sessionId) return { ok: false }
    return { ok: manager.setPermissions(args.sessionId, args.permissions) }
  })
  ipc.handle('chat:send', (caller, args) => {
    // An indicator only writes into the conversation of its own session.
    if (caller.sessionId !== args.sessionId) return { ok: false }
    return manager.chatSend(args.sessionId, args.text)
  })

  // accept dialog
  ipc.handle('accept:getInit', (caller) => manager.acceptInit(own(caller)))
  ipc.handle('accept:respond', (caller, decision) => manager.acceptRespond(own(caller), decision))

  // viewer window
  ipc.handle('viewer:getInit', (caller) => manager.viewerInit(own(caller)))
  ipc.handle('viewer:submitPassword', (caller, args) => manager.viewerSubmitPassword(own(caller), args))
  ipc.handle('viewer:end', (caller) => manager.viewerEnd(own(caller)))
  ipc.handle('viewer:retry', (caller, args) => manager.viewerRetry(own(caller), args))
  ipc.on('viewer:permissions', (caller, args) => {
    if (caller.sessionId !== null) manager.viewerPermissions(caller.sessionId, args.permissions)
  })

  // host engine
  ipc.handle('host:getInit', (caller) => manager.hostInit(own(caller)))
  ipc.on('host:chat', (caller, message) => {
    if (caller.sessionId !== null) manager.chatReceived(caller.sessionId, message)
  })

  // WebRTC plumbing
  ipc.handle('rtc:begin', (caller) => manager.rtcBegin(rtcRole(caller), own(caller)))
  ipc.handle('rtc:sendDescription', (caller, description) => manager.rtcSendDescription(rtcRole(caller), own(caller), description))
  ipc.handle('rtc:verify', (caller, args) => manager.rtcVerify(rtcRole(caller), own(caller), args))
  ipc.on('rtc:candidate', (caller, candidate) => {
    if (caller.sessionId !== null) manager.rtcCandidate(rtcRole(caller), caller.sessionId, candidate)
  })
  ipc.on('rtc:status', (caller, status) => {
    if (caller.sessionId !== null) manager.rtcStatus(rtcRole(caller), caller.sessionId, status)
  })
}
