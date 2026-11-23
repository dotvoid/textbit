// Errors the server deals with and goes on after: each one reaches onError
import { afterEach, describe, expect, it } from 'vitest'
import * as Y from '@y/y'
import type { AddressInfo } from 'node:net'
import { createClient, type Client } from '@dotvoid/y-quorum-client'
import { defineType, object, text } from '@dotvoid/y-quorum-client/model'
import type { Principal } from '@dotvoid/y-quorum-client/protocol'
import {
  createServer, memory, type ErrorContext, type Node, type QuorumServer, type ServerOptions, type ServerType,
  type Storage
} from '../lib'

const paragraph = (id: string, words: string) =>
  ({ id, type: 'base/text', class: 'text', children: [{ text: words }] })
const article: ServerType = defineType('example/article', { content: object({ body: text() }) })
const alice: Principal = { kind: 'person', id: 'alice', name: 'Alice' }

let server: QuorumServer | undefined
const clients: Client[] = []

async function start(storage: Storage, errors: ErrorContext[], more: Partial<ServerOptions> = {}) {
  server = createServer({
    types: [article],
    storage,
    authenticate: () => ({ principal: alice, namespaces: ['news'] }),
    idle: 60_000,
    onError: (_error, context) => errors.push(context),
    ...more
  })
  const http = await server.listen(0)
  const url = `ws://localhost:${(http.address() as AddressInfo).port}`
  if (more.node) {
    more.node.address = url
  }
  await server.create('news', 'd-1', 'example/article', { body: [paragraph('p', 'Calm.')] })
  const client = createClient({ url, token: 'alice' })
  clients.push(client)
  return client.open('news', 'd-1')
}

const type = (handle: { doc: Y.Doc }, words: string) =>
  ((handle.doc.get('content').getAttr('body') as Y.Node).get(0) as Y.Node).insert(0, words)

afterEach(async () => {
  clients.splice(0).forEach((client) => client.close())
  await server?.close().catch(() => undefined)
  server = undefined
})

describe('errors are reported, not swallowed', () => {
  it('a checkpoint that fails, without failing the write', async () => {
    const errors: ErrorContext[] = []
    const storage = memory()
    const handle = await start({
      ...storage,
      checkpoint: () => Promise.reject(new Error('The disk is full'))
    }, errors, { checkpointEvery: 1 })
    type(handle, 'One. ')
    await expect.poll(() => errors).toContainEqual({ during: 'checkpoint', namespace: 'news', id: 'd-1' })
    // The write was stored all the same, and the client told so
    await expect.poll(() => handle.hasUnsavedChanges).toBe(false)
  })

  it('a lease that cannot be renewed', async () => {
    const errors: ErrorContext[] = []
    const storage = memory()
    let fail = false
    const node: Node = { id: 'n-1', address: '' }
    await start({
      ...storage,
      lease: (...args) => (fail ? Promise.reject(new Error('The database is away')) : storage.lease!(...args))
    }, errors, { node, nodeSecret: 'secret', leaseTtl: 150 })
    fail = true
    await expect.poll(() => errors).toContainEqual({ during: 'renew-lease', namespace: 'news', id: 'd-1' })
  })
})
