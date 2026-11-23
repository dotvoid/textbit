// Sessions where authentication gets messy: an identity provider that fails
// for a moment, a token that runs out while a device sleeps, and someone else
// signing in on the same device
import { afterEach, describe, expect, it } from 'vitest'
import * as Y from '@y/y'
import type { AddressInfo } from 'node:net'
import { createClient, type Client, type Status } from '@dotvoid/y-quorum-client'
import { defineType, object, text } from '@dotvoid/y-quorum-client/model'
import type { Principal } from '@dotvoid/y-quorum-client/protocol'
import {
  createServer, memory, type Authenticated, type QuorumServer, type ServerOptions, type ServerType, type Storage
} from '../lib'

const paragraph = (id: string, words: string) =>
  ({ id, type: 'base/text', class: 'text', children: [{ text: words }] })
const article: ServerType = defineType('example/article', { content: object({ body: text() }) })
const alice: Principal = { kind: 'person', id: 'alice', name: 'Alice' }
const bob: Principal = { kind: 'person', id: 'bob', name: 'Bob' }

const servers: QuorumServer[] = []
const clients: Client[] = []

async function start(
  storage: Storage,
  authenticate: (token: string) => Authenticated | null | Promise<Authenticated | null>,
  port = 0,
  more: Partial<ServerOptions> = {}
) {
  const server = createServer({
    types: [article], storage, authenticate, idle: 50, onError: () => undefined, ...more
  })
  servers.push(server)
  const http = await server.listen(port)
  return { server, port: (http.address() as AddressInfo).port }
}

const as = (principal: Principal): Authenticated => ({ principal, namespaces: ['news'] })
const textOf = (doc: Y.Doc) => ((doc.get('content').getAttr('body') as Y.Node).get(0) as Y.Node)
  .toDelta().children.map((op) => (op as { insert?: unknown }).insert).join('')
const until = async (check: () => boolean, timeout = 4000) => {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeout) {
      throw new Error('Timed out')
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

afterEach(async () => {
  clients.splice(0).forEach((client) => client.close())
  for (const server of servers.splice(0)) {
    await server.close().catch(() => undefined)
  }
})

describe('a token that could not be checked', () => {
  it('is tried again, not taken as refused', async () => {
    let calls = 0
    const { port } = await start(memory(), () => {
      calls += 1
      if (calls === 1) {
        throw new Error('The identity provider did not answer')
      }
      return as(alice)
    })
    const client = createClient({ url: `ws://localhost:${port}`, token: 'alice' })
    clients.push(client)
    await expect(client.ready).resolves.toMatchObject({ principal: alice })
    expect(client.status).toBe('connected')
    expect(calls).toBe(2)
  })
})

describe('a token refused once the client was welcomed', () => {
  it('asks for a new token and goes on, keeping what was typed meanwhile', { timeout: 10_000 }, async () => {
    const storage = memory()
    const first = await start(storage, (token) => (token === 'old' || token === 'fresh' ? as(alice) : null))
    await first.server.create('news', 'a-1', 'example/article', { body: [paragraph('p', 'Calm.')] })
    const asked: boolean[] = []
    const client = createClient({
      url: `ws://localhost:${first.port}`,
      token: ({ refused }) => {
        asked.push(refused)
        return refused ? 'fresh' : 'old'
      }
    })
    clients.push(client)
    const statuses: Status[] = []
    client.on('status', (status) => statuses.push(status))
    const handle = await client.open('news', 'a-1')

    // The server goes away; typed while it is away
    await first.server.close()
    textOf(handle.doc)
    ;((handle.doc.get('content').getAttr('body') as Y.Node).get(0) as Y.Node).insert(0, 'Still ')
    expect(handle.hasUnsavedChanges).toBe(true)

    // Back, and the old token has run out
    await start(storage, (token) => (token === 'fresh' ? as(alice) : null), first.port)
    await until(() => client.status === 'connected' && !handle.hasUnsavedChanges, 8000)
    expect(statuses).toContain('unauthenticated')
    expect(statuses).not.toContain('closed')
    expect(asked).toContain(true)
    expect(textOf(handle.doc)).toBe('Still Calm.')
  })

  it('setToken keeps the token function for reconnecting', async () => {
    const storage = memory()
    let issued = 0
    const first = await start(storage, (token) => (token.startsWith('t') ? as(alice) : null))
    const client = createClient({ url: `ws://localhost:${first.port}`, token: () => `t${++issued}` })
    clients.push(client)
    await client.ready
    client.setToken('t-now')
    await first.server.close()
    await start(storage, (token) => (token.startsWith('t') && token !== 't-now' ? as(alice) : null), first.port)
    await until(() => client.status === 'connected')
    expect(issued).toBe(2)
  })
})

describe('someone else signed in on reconnecting', () => {
  it('closes the client, and nothing of the first person goes out as the second', async () => {
    const storage = memory()
    const first = await start(storage, () => as(alice))
    await first.server.create('news', 'b-1', 'example/article', { body: [paragraph('p', 'Calm.')] })
    // One session the tabs share: whoever signed in last
    const client = createClient({ url: `ws://localhost:${first.port}`, token: () => 'session' })
    clients.push(client)
    const handle = await client.open('news', 'b-1')
    const refused: string[] = []
    client.on('refused', ({ code }) => refused.push(code))
    const closed: string[] = []
    handle.on('closed', ({ code }) => closed.push(code))
    const rejected: number[] = []
    handle.on('rejected', ({ updates }) => rejected.push(updates.length))

    await first.server.close()
    ;((handle.doc.get('content').getAttr('body') as Y.Node).get(0) as Y.Node).insert(0, 'Alice: ')
    const second = await start(storage, () => as(bob), first.port)
    await until(() => client.status === 'closed')

    expect(refused).toEqual(['principal-changed'])
    expect(closed).toEqual(['principal-changed'])
    // Neither sent as Bob's nor handed to Bob's app
    expect(rejected).toEqual([])
    expect((await second.server.read('news', 'b-1'))?.json.body).toMatchObject([{ children: [{ text: 'Calm.' }] }])
    expect((await storage.log('news', 'b-1')).map((entry) => entry.actor.by)).toEqual([])
  })
})

describe('a session that ends', () => {
  it('is closed when the token runs out, and comes back with a fresh one', async () => {
    let issued = 0
    const { server, port } = await start(memory(), () => ({ ...as(alice), expiresAt: Date.now() + 300 }))
    await server.create('news', 'e-1', 'example/article', { body: [paragraph('p', 'Calm.')] })
    const client = createClient({ url: `ws://localhost:${port}`, token: () => `t${++issued}` })
    clients.push(client)
    const statuses: Status[] = []
    client.on('status', (status) => statuses.push(status))
    await client.open('news', 'e-1')
    await until(() => statuses.includes('unauthenticated'))
    await until(() => client.status === 'connected', 8000)
    expect(issued).toBeGreaterThan(1)
  })

  it('goes on when a fresh token comes before it runs out', async () => {
    const lasting: Record<string, number> = { short: 300, long: 60_000 }
    const { server, port } = await start(memory(), (token) =>
      ({ ...as(alice), expiresAt: Date.now() + lasting[token] }))
    await server.create('news', 'e-2', 'example/article', { body: [paragraph('p', 'Calm.')] })
    const client = createClient({ url: `ws://localhost:${port}`, token: 'short' })
    clients.push(client)
    const statuses: Status[] = []
    client.on('status', (status) => statuses.push(status))
    await client.open('news', 'e-2')
    client.setToken('long')
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(statuses).not.toContain('unauthenticated')
    expect(client.status).toBe('connected')
  })

  it('refuses a token that has already run out', async () => {
    const { port } = await start(memory(), () => ({ ...as(alice), expiresAt: Date.now() - 1 }))
    const client = createClient({ url: `ws://localhost:${port}`, token: 'old' })
    clients.push(client)
    await expect(client.ready).rejects.toMatchObject({ code: 'unauthenticated' })
  })

  it('disconnect signs someone out: back in only if authenticate still lets them', async () => {
    const revoked = new Set<string>()
    const { server, port } = await start(memory(), (token) =>
      (revoked.has(token) ? null : as(token === 'alice' ? alice : bob)))
    await server.create('news', 'e-3', 'example/article', { body: [paragraph('p', 'Calm.')] })
    const first = createClient({ url: `ws://localhost:${port}`, token: () => 'alice' })
    const second = createClient({ url: `ws://localhost:${port}`, token: () => 'bob' })
    clients.push(first, second)
    await Promise.all([first.open('news', 'e-3'), second.open('news', 'e-3')])
    revoked.add('alice')
    server.disconnect('person:alice')
    await until(() => first.status === 'unauthenticated')
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(first.status).not.toBe('connected')
    expect(second.status).toBe('connected')
  })
})

describe('roles changed in the host', () => {
  it('take effect at reauthorize, not at the next token', async () => {
    const roles: Record<string, string[] | null> = { alice: ['editor'], bob: ['editor'] }
    const { server, port } = await start(memory(), (token) => as(token === 'alice' ? alice : bob), 0, {
      authorize: ({ principal }) => roles[principal.id] ?? null
    })
    await server.create('news', 'r-1', 'example/article', { body: [paragraph('p', 'Calm.')] })
    const first = createClient({ url: `ws://localhost:${port}`, token: 'alice' })
    const second = createClient({ url: `ws://localhost:${port}`, token: 'bob' })
    clients.push(first, second)
    const [mine, theirs] = await Promise.all([first.open('news', 'r-1'), second.open('news', 'r-1')])
    let closed = false
    theirs.on('closed', () => {
      closed = true
    })
    roles.alice = ['reader']
    roles.bob = null
    await server.reauthorize({ namespace: 'news', id: 'r-1' })
    await until(() => !mine.capabilities.write && closed)
  })

  it('reauthorize asks only for what it names', async () => {
    const asked: string[] = []
    const { server, port } = await start(memory(), (token) => as(token === 'alice' ? alice : bob), 0, {
      authorize: ({ principal }) => {
        asked.push(principal.id)
        return ['editor']
      }
    })
    await server.create('news', 'r-2', 'example/article', { body: [paragraph('p', 'Calm.')] })
    const first = createClient({ url: `ws://localhost:${port}`, token: 'alice' })
    const second = createClient({ url: `ws://localhost:${port}`, token: 'bob' })
    clients.push(first, second)
    await Promise.all([first.open('news', 'r-2'), second.open('news', 'r-2')])
    asked.length = 0
    await server.reauthorize({ principal: 'person:bob' })
    expect(asked).toEqual(['bob'])
  })
})
