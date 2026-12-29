/**
 * M3 main-session: the signaling client and the session manager.
 */
import { createSessionManager, type SessionManagerHandle } from './session/manager'
import { createSignalingClient } from './signaling/client'
import type { MainContext, ModuleHandle, SessionServices } from './types'

export interface SessionHandle extends ModuleHandle<SessionServices> {
  /** The manager with the methods `src/main/ipc/session.ts` needs. */
  readonly manager: SessionManagerHandle
}

export function createSessionServices(ctx: MainContext): SessionHandle {
  const signaling = createSignalingClient({
    config: ctx.config,
    identity: ctx.identity,
    peers: ctx.peers,
    env: { appVersion: ctx.env.appVersion, platform: ctx.env.platform },
    log: ctx.log.child('signaling'),
    localServer: ctx.localServer
  })
  // The manager reads the services of the other modules lazily, through the context.
  const manager = createSessionManager({
    env: ctx.env,
    log: ctx.log,
    config: ctx.config,
    identity: ctx.identity,
    peers: ctx.peers,
    windows: ctx.windows,
    notifier: ctx.notifier,
    signaling,
    get capability() {
      return ctx.capability
    },
    get displays() {
      return ctx.displays
    },
    get input() {
      return ctx.input
    }
  })
  return {
    services: { signaling, sessions: manager },
    manager,
    start() {
      manager.start()
      signaling.start()
    }
  }
}
