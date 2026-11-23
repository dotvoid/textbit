// Workflow in the server process: a change and its records as one, against the
// content an approver saw, and functions that stay within the caller's rights
import { afterEach, describe, expect, it } from 'vitest'
import type { AddressInfo } from 'node:net'
import { createClient, type Client } from '@dotvoid/y-quorum-client'
import { defineType, object, oneOf, text } from '@dotvoid/y-quorum-client/model'
import type { Principal } from '@dotvoid/y-quorum-client/protocol'
import { createServer, memory, type QuorumServer, type ServerOptions, type ServerType, type Storage } from '../lib'

const paragraph = (id: string, words: string) =>
  ({ id, type: 'base/text', class: 'text', children: [{ text: words }] })
const people: Record<string, Principal> = {
  alice: { kind: 'person', id: 'alice', name: 'Alice' },
  mallory: { kind: 'person', id: 'mallory', name: 'Mallory' }
}
const article: ServerType = {
  ...defineType('example/article', {
    content: object({ body: text(), status: oneOf(['draft', 'published']) }),
    records: { 'status.changed': {} }
  }),
  // Nothing more is written or recorded once it is published
  policy: ({ content, roles }) => {
    const draft = content.getAttr('status') !== 'published'
    return { read: roles.length > 0, write: draft, records: draft ? ['status.changed'] : [] }
  }
}

let server: QuorumServer
let storage: Storage
const clients: Client[] = []

async function start(more: Partial<ServerOptions> = {}) {
  storage = memory()
  server = createServer({
    types: [article],
    storage,
    authenticate: (token) => (people[token]
      ? { principal: people[token], namespaces: token === 'alice' ? ['news'] : ['sport'] }
      : null),
    ...more
  })
  const http = await server.listen(0)
  await server.create('news', 'a-1', 'example/article', { body: [paragraph('p', 'Calm.')], status: 'draft' })
  return `ws://localhost:${(http.address() as AddressInfo).port}`
}

const alice = { principal: people.alice }
const publish = { records: [{ kind: 'status.changed', data: { to: 'published' } }] }

afterEach(async () => {
  clients.splice(0).forEach((client) => client.close())
  await server?.close()
})

describe('a change with its records', () => {
  it('is judged as the document was before, and stored with them in one append', async () => {
    await start()
    const result = await server.transact('news', 'a-1', alice, (content) => content.setAttr('status', 'published'), publish)
    expect(result).toMatchObject({ ok: true, seq: 1, records: [{ seq: 1, kind: 'status.changed' }] })
    expect(await storage.log('news', 'a-1')).toHaveLength(1)
    expect((await storage.load('news', 'a-1'))?.records).toMatchObject([{ kind: 'status.changed', data: { to: 'published' } }])
  })

  it('is refused whole when a record is not allowed', async () => {
    await start()
    const result = await server.transact('news', 'a-1', alice, (content) => content.setAttr('status', 'published'),
      { records: [{ kind: 'unknown.kind', data: null }] })
    expect(result).toMatchObject({ ok: false, code: 'not-allowed' })
    expect(await storage.log('news', 'a-1')).toEqual([])
    expect((await server.read('news', 'a-1'))?.json.status).toBe('draft')
  })

  it('with ifSeq, only against the content the approver saw', async () => {
    await start()
    const seen = (await server.read('news', 'a-1'))!.seq
    await server.transact('news', 'a-1', alice, (content) => content.setAttr('status', 'draft'))
    await server.transact('news', 'a-1', alice, (content) => {
      ((content.getAttr('body') as import('@y/y').Node).get(0) as import('@y/y').Node).insert(0, 'Not ')
    })
    const result = await server.transact('news', 'a-1', alice, (content) => content.setAttr('status', 'published'),
      { ...publish, ifSeq: seen })
    expect(result).toMatchObject({ ok: false, code: 'conflict' })
    expect((await server.read('news', 'a-1'))?.json.status).toBe('draft')
  })
})

describe('code in the server process, for a caller', () => {
  it('is refused where authorize gives the actor nothing', async () => {
    await start({ authorize: ({ principal }) => (principal.id === 'alice' ? ['editor'] : null) })
    const result = await server.transact('news', 'a-1', { principal: people.mallory },
      (content) => content.setAttr('status', 'published'))
    expect(result).toMatchObject({ ok: false, code: 'not-found' })
    expect((await server.read('news', 'a-1'))?.json.status).toBe('draft')
  })

  it('rpc handlers work within the caller’s namespaces', async () => {
    const url = await start({
      rpc: {
        publish: async (args, { server: as }) => {
          const { namespace, id } = args as { namespace: string, id: string }
          return as.transact(namespace, id, (content) => content.setAttr('status', 'published'), publish)
        },
        peek: async (args, { server: as }) => {
          const { namespace, id } = args as { namespace: string, id: string }
          return (await as.read(namespace, id)) ?? null
        }
      }
    })
    // Mallory may enter sport only
    const mallory = createClient({ url, token: 'mallory' })
    clients.push(mallory)
    expect(await mallory.rpc('publish', { namespace: 'news', id: 'a-1' })).toMatchObject({ ok: false, code: 'not-found' })
    expect(await mallory.rpc('peek', { namespace: 'news', id: 'a-1' })).toBeNull()
    expect((await server.read('news', 'a-1'))?.json.status).toBe('draft')

    const alicesClient = createClient({ url, token: 'alice' })
    clients.push(alicesClient)
    expect(await alicesClient.rpc('publish', { namespace: 'news', id: 'a-1' })).toMatchObject({ ok: true })
    expect((await server.read('news', 'a-1'))?.json.status).toBe('published')
  })
})
