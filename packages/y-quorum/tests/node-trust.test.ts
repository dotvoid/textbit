// What nodes trust of each other, and what a socket may do before it says who it is
import { afterEach, describe, expect, it } from 'vitest'
import type { AddressInfo } from 'node:net'
import { PROTOCOL_VERSION, ToClient, ToServer, type Principal } from '@dotvoid/y-quorum-client/protocol'
import { defineType, object, text } from '@dotvoid/y-quorum-client/model'
import {
  createServer, memory, type Authenticated, type Node, type QuorumServer, type ServerOptions,
  type ServerType
} from '../lib'
import { nodeToken } from '../lib/cluster'
import { RawClient } from './_raw'

const article: ServerType = defineType('example/article', { content: object({ body: text() }) })
const alice: Principal = { kind: 'person', id: 'alice', name: 'Alice' }
const secret = 'shared between the nodes'

const servers: QuorumServer[] = []
const raws: RawClient[] = []

async function start(options: Partial<ServerOptions> = {}): Promise<number> {
  const self: Node = { id: 'a', address: '' }
  const server = createServer({
    types: [article],
    storage: memory(),
    authenticate: (token) => (token === 'alice' ? { principal: alice, namespaces: '*' } : null),
    node: self,
    nodeSecret: secret,
    ...options
  })
  const port = (await server.listen(0)).address() as AddressInfo
  self.address = `ws://localhost:${port.port}`
  servers.push(server)
  return port.port
}

async function connect(port: number) {
  const raw = await RawClient.connect(port)
  raws.push(raw)
  return raw
}

const closedSoon = async (raw: RawClient, timeout = 2000) => {
  const start = Date.now()
  while (!raw.closed && Date.now() - start < timeout) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return raw.closed
}

const everyone: Authenticated = { principal: alice, namespaces: '*' }

afterEach(async () => {
  raws.splice(0).forEach((raw) => raw.close())
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

describe('between nodes', () => {
  it('a link sends node messages only: it opens no document', async () => {
    const port = await start()
    const link = await connect(port)
    link.send(ToServer.HELLO, {
      protocol: PROTOCOL_VERSION,
      token: nodeToken(secret, everyone, { from: 'b', to: 'a', link: true })
    })
    await link.next(ToClient.WELCOME)
    link.send(ToServer.OPEN, { ref: 1, namespace: 'news', id: 'a-1', mode: 'open' }, new Uint8Array())
    expect((await link.next(ToClient.REFUSED)).header.code).toBe('not-allowed')
    await expect(link.next(ToClient.OPENED, () => true, 300)).rejects.toThrow()
  })

  it('a node’s token is good only at the node it names', async () => {
    const port = await start()
    const relay = await connect(port)
    relay.send(ToServer.HELLO, {
      protocol: PROTOCOL_VERSION,
      token: nodeToken(secret, everyone, { from: 'b', to: 'c' })
    })
    expect((await relay.next(ToClient.REFUSED)).header.code).toBe('unauthenticated')
  })

  it('a relay ends when the session of the client it speaks for does', async () => {
    const port = await start()
    const relay = await connect(port)
    const auth = { ...everyone, expiresAt: Date.now() + 300 }
    relay.send(ToServer.HELLO, {
      protocol: PROTOCOL_VERSION,
      token: nodeToken(secret, auth, { from: 'b', to: 'a' })
    })
    await relay.next(ToClient.WELCOME)
    expect((await closedSoon(relay))?.code).toBe(4401)
  })
})

describe('before HELLO', () => {
  it('a socket may send only a small frame: a huge token is never checked', async () => {
    let asked = 0
    const port = await start({
      authenticate: () => {
        asked++
        return null
      }
    })
    const raw = await connect(port)
    raw.send(ToServer.HELLO, { protocol: PROTOCOL_VERSION, token: 'x'.repeat(64 * 1024) })
    expect(await closedSoon(raw)).toBeDefined()
    expect(asked).toBe(0)
  })

  it('past maxConnections, a socket is told to come back later', async () => {
    const port = await start({ maxConnections: 2 })
    await connect(port)
    await connect(port)
    const third = await connect(port)
    expect((await closedSoon(third))?.code).toBe(1013)
  })

  it('past maxGreetings tokens being checked, a HELLO is told to come back later', async () => {
    let answer: (auth: Authenticated) => void = () => undefined
    const port = await start({
      maxGreetings: 1,
      authenticate: () => new Promise<Authenticated>((resolve) => {
        answer = resolve
      })
    })
    const first = await connect(port)
    first.send(ToServer.HELLO, { protocol: PROTOCOL_VERSION, token: 'alice' })
    await new Promise((resolve) => setTimeout(resolve, 50))
    const second = await connect(port)
    second.send(ToServer.HELLO, { protocol: PROTOCOL_VERSION, token: 'alice' })
    expect((await second.next(ToClient.REFUSED)).header.code).toBe('unavailable')
    answer(everyone)
    await first.next(ToClient.WELCOME)
  })
})

describe('presence', () => {
  it('a connection follows a limited number of namespaces', async () => {
    const port = await start()
    const raw = await connect(port)
    raw.send(ToServer.HELLO, { protocol: PROTOCOL_VERSION, token: 'alice' })
    await raw.next(ToClient.WELCOME)
    for (let i = 0; i <= 100; i++) {
      raw.send(ToServer.PRESENCE, { namespace: `team-${i}`, follow: true })
    }
    expect((await raw.next(ToClient.REFUSED)).header.code).toBe('over-limit')
  })
})
