// What a host's store gets when it fails: tried again, reported, and one
// failing document stops no other from being stored
import { afterEach, describe, expect, it } from 'vitest'
import * as Y from '@y/y'
import type { AddressInfo } from 'node:net'
import { createClient, type Client } from '@dotvoid/y-quorum-client'
import { defineType, object, text } from '@dotvoid/y-quorum-client/model'
import type { Principal } from '@dotvoid/y-quorum-client/protocol'
import { createServer, host, memory, type ErrorContext, type HostDocument, type HostStore, type QuorumServer, type ServerType } from '../lib'

const paragraph = (id: string, words: string) =>
  ({ id, type: 'base/text', class: 'text', children: [{ text: words }] })
const article: ServerType = defineType('example/article', { content: object({ body: text() }) })
const alice: Principal = { kind: 'person', id: 'alice', name: 'Alice' }

let server: QuorumServer | undefined
const clients: Client[] = []

async function start(store: HostStore, errors: ErrorContext[]) {
  server = createServer({
    types: [article],
    storage: host(store, { cache: memory() }),
    authenticate: () => ({ principal: alice, namespaces: ['news'] }),
    settleAfter: 20,
    idle: 60_000,
    onError: (_error, context) => errors.push(context)
  })
  const http = await server.listen(0)
  const client = createClient({ url: `ws://localhost:${(http.address() as AddressInfo).port}`, token: 'alice' })
  clients.push(client)
  return client
}

const type = (handle: { doc: Y.Doc }, words: string) =>
  ((handle.doc.get('content').getAttr('body') as Y.Node).get(0) as Y.Node).insert(0, words)
const textOf = (document: HostDocument | undefined) =>
  ((document?.content.body as Array<{ children: Array<{ text: string }> }>)?.[0]?.children[0]?.text)

afterEach(async () => {
  clients.splice(0).forEach((client) => client.close())
  await server?.close()
  server = undefined
})

describe('a host whose store fails', () => {
  it('is given the document again, and the failures are reported', async () => {
    const kept = new Map<string, HostDocument>([
      ['d-1', { type: 'example/article', content: { body: [paragraph('p', 'Calm.')] } }]
    ])
    let failures = 2
    const errors: ErrorContext[] = []
    const client = await start({
      delete: async () => undefined,
      store: async (_namespace, id, document) => {
        if (failures-- > 0) {
          throw new Error('The database is away')
        }
        kept.set(id, document)
      }
    }, errors)
    await server!.create('news', 'd-1', 'example/article', kept.get('d-1')!.content)
    const handle = await client.open('news', 'd-1')
    type(handle, 'Still ')
    await expect.poll(() => textOf(kept.get('d-1')), { timeout: 3000 }).toBe('Still Calm.')
    expect(errors.filter(({ during }) => during === 'settle')).toHaveLength(2)
    expect(errors[0]).toMatchObject({ namespace: 'news', id: 'd-1' })
  })

  it('on closing, stops no other document from being stored', async () => {
    const kept = new Map<string, HostDocument>([
      ['bad', { type: 'example/article', content: { body: [paragraph('p', 'Bad.')] } }],
      ['good', { type: 'example/article', content: { body: [paragraph('p', 'Good.')] } }]
    ])
    const errors: ErrorContext[] = []
    const client = await start({
      delete: async () => undefined,
      store: async (_namespace, id, document) => {
        if (id === 'bad') {
          throw new Error('Never stored')
        }
        kept.set(id, document)
      }
    }, errors)
    for (const id of ['bad', 'good']) {
      await server!.create('news', id, 'example/article', kept.get(id)!.content)
    }
    const bad = await client.open('news', 'bad')
    const good = await client.open('news', 'good')
    type(bad, 'Very ')
    type(good, 'Very ')
    await expect.poll(() => !bad.hasUnsavedChanges && !good.hasUnsavedChanges).toBe(true)

    await server!.close()
    server = undefined
    expect(textOf(kept.get('good'))).toBe('Very Good.')
    expect(errors.some(({ during, id }) => during === 'unload' && id === 'bad')).toBe(true)
  })
})
