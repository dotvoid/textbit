import type { Presence, Principal } from '@dotvoid/y-quorum-client/protocol'
import type { ServerOptions } from './types'

/**
 * Someone as others see them in presence and awareness: their kind and id,
 * and what the host's `presence` gives, by default their name. Nothing else
 * of the principal leaves the server.
 */
export function presenceOf(principal: Principal, options: Pick<ServerOptions, 'presence'>): Presence {
  const shown = options.presence ? options.presence(principal) : { name: principal.name }
  return { ...shown, kind: principal.kind, id: principal.id }
}
