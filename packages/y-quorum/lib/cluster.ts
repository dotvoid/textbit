// More than one node: each document is held by one node at a time, by a
// lease in storage. A node a client reaches for a document it does not hold
// passes that document's frames on to the node that does, over a relay: a
// connection of its own to that node, speaking for the client.
//
// A relay says who it speaks for with the client's authentication, signed with
// the secret the nodes share, so only another node can. A token names the node
// that made it and the node it is for, and is good for half a minute: long
// enough to say hello or renew with, not to keep if taken. It is checked when
// it is given; a relay then lasts as long as the client's session.
import { createHmac, timingSafeEqual } from 'node:crypto'
import WebSocket, { type ClientOptions } from 'ws'
import { PROTOCOL_VERSION, ToClient, ToServer, decodeFrame, encodeFrame } from '@dotvoid/y-quorum-client/protocol'
import type { Authenticated } from './types'

const PREFIX = 'y-quorum-node '
const LIFETIME = 30_000

/**
 * What a node's token says: who it speaks for, the node that made it, and
 * whether it is a link, the node itself speaking, rather than a relay for one
 * client
 */
export interface NodeClaim {
  auth: Authenticated
  /** The id of the node that made it */
  from: string
  link: boolean
}

/** Who a token is from and for, and whether it is for a link */
export interface NodeTokenOptions {
  /** The id of the node making it */
  from: string
  /** The id of the node it is for: no other takes it */
  to: string
  link?: boolean
}

/** A token one node gives another, speaking for a client, or for itself as a link */
export function nodeToken(
  secret: string, auth: Authenticated, { from, to, link = false }: NodeTokenOptions
): string {
  const claim = { auth, link, iss: from, aud: to, exp: Date.now() + LIFETIME }
  const body = Buffer.from(JSON.stringify(claim)).toString('base64url')
  return `${PREFIX}${body}.${sign(secret, body)}`
}

/**
 * What a node's token says, when it is one, for the node `self` and still
 * good; nothing otherwise
 */
export function readNodeToken(
  secret: string | undefined, token: string, self: string | undefined
): NodeClaim | undefined {
  if (!secret || !self || !token.startsWith(PREFIX)) {
    return undefined
  }
  const [body, mac] = token.slice(PREFIX.length).split('.')
  if (!body || !mac) {
    return undefined
  }
  const expected = Buffer.from(sign(secret, body))
  const given = Buffer.from(mac)
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    return undefined
  }
  const claim = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as
    { auth: Authenticated, link?: boolean, iss: string, aud: string, exp: number }
  if (!(claim.exp > Date.now()) || claim.aud !== self || typeof claim.iss !== 'string') {
    return undefined
  }
  return { auth: claim.auth, from: claim.iss, link: claim.link === true }
}

function sign(secret: string, body: string): string {
  return createHmac('sha256', secret).update(body).digest('base64url')
}

/** A connection to another node, speaking for one client */
export interface Relay {
  send(frame: Uint8Array): void
  close(): void
}

/**
 * Opens a relay to the node at `address`, for a client: resolves once that
 * node has welcomed it. Frames from it, but the welcome, go to `received`;
 * `closed` is called once when it ends, for whatever reason. A link is the
 * node speaking for itself, the only one that may send NODE_MESSAGE.
 */
/**
 * What a node checks of another it connects to over `wss`, and shows it: a
 * certificate authority of your own, a client certificate
 */
export type NodeTls = Pick<ClientOptions, 'ca' | 'cert' | 'key' | 'passphrase' | 'rejectUnauthorized'>

export function openRelay(
  address: string,
  secret: string,
  auth: Authenticated,
  received: (frame: Uint8Array) => void,
  closed: () => void,
  { from, to, link = false, timeout = 2000, tls }:
    NodeTokenOptions & { timeout?: number, tls?: NodeTls }
): Promise<Relay> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(address, tls)
    socket.binaryType = 'arraybuffer'
    let welcomed = false
    let ended = false
    const end = () => {
      if (!ended) {
        ended = true
        closed()
      }
    }
    const timer = setTimeout(() => {
      socket.terminate()
      reject(new Error(`y-quorum: no answer from the node at ${address}`))
    }, timeout)
    socket.on('open', () => {
      socket.send(encodeFrame(ToServer.HELLO, { protocol: PROTOCOL_VERSION, token: nodeToken(secret, auth, { from, to, link }) }))
    })
    socket.on('message', (data: ArrayBuffer) => {
      const bytes = new Uint8Array(data)
      if (welcomed) {
        received(bytes)
        return
      }
      const frame = decodeFrame(bytes)
      if (frame?.type === ToClient.WELCOME) {
        welcomed = true
        clearTimeout(timer)
        resolve({
          send: (out) => {
            if (socket.readyState === socket.OPEN) {
              socket.send(out)
            }
          },
          close: () => socket.close()
        })
      } else if (frame?.type === ToClient.REFUSED) {
        clearTimeout(timer)
        socket.close()
        reject(new Error(`y-quorum: the node at ${address} refused the relay`))
      }
    })
    socket.on('error', (error) => {
      if (!welcomed) {
        clearTimeout(timer)
        reject(error)
      }
    })
    socket.on('close', () => {
      clearTimeout(timer)
      if (welcomed) {
        end()
      }
    })
  })
}
