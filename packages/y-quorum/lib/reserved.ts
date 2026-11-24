// The principals the server acts as itself. Nobody else may be one: what they
// wrote would read as the server's own in the log and the history.
import type { Principal } from '@dotvoid/y-quorum-client/protocol'

/**
 * Service ids the server writes under: `system` makes documents created from
 * code with no actor given, `server` signs the history, `y-quorum` repairs,
 * and `node:<id>` is a node speaking to the others
 */
export const RESERVED_SERVICES: readonly string[] = ['system', 'server', 'y-quorum']

/** Whether a principal is one the server acts as itself */
export function isReserved(principal: Pick<Principal, 'kind' | 'id'>): boolean {
  return principal.kind === 'service' &&
    (RESERVED_SERVICES.includes(principal.id) || principal.id.startsWith('node:'))
}
