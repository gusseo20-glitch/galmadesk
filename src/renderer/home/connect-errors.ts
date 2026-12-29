import type { ConnectError } from '@shared/ipc'
import type { MessageKey } from '@shared/i18n'

/** Sentence shown under the id field for each way `connect:start` can refuse. `known` = the id is in the user's list. */
export function connectErrorKey(error: ConnectError, known: boolean): MessageKey {
  switch (error) {
    case 'id-invalid':
      return 'errors.idIncomplete'
    case 'id-self':
      return 'errors.idSelf'
    case 'no-server':
    case 'server-offline':
      return 'errors.noServer'
    case 'peer-offline':
      return known ? 'errors.peerOffline' : 'errors.idNotFound'
    case 'rate-limited':
      return 'errors.rateLimited'
    case 'too-many-sessions':
      return 'errors.tooManySessions'
    case 'blocked':
    case 'not-allowed':
      return 'errors.blocked'
    case 'incoming-disabled':
      return 'errors.incomingDisabled'
    case 'busy':
      return 'errors.busy'
    case 'version':
      return 'errors.versionMismatch'
    case 'declined-recently':
      return 'errors.declinedRecently'
    case 'internal':
      return 'errors.unknown'
  }
}
