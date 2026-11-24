// Errors the server deals with and goes on after: each one reaches onError
import { afterEach, describe, expect, it } from 'vitest'
import * as Y from '@y/y'
import type { AddressInfo } from 'node:net'
import { createClient, type Client } from '@dotvoid/y-quorum-client'
import { defineType, object, text } from '@dotvoid/y-quorum-client/model'
import type { Principal } from '@dotvoid/y-quorum-client/protocol'
import {
  createServer, memory, verifyHistory, type ErrorContext, type Node, type QuorumServer, type ServerOptions, type ServerType,
  type Storage
} from '../lib'
import { historyOf } from './_history'

const paragraph = (id: string, words: string) =>
  ({ id, type: 'base/text', class: 'text', children: [{ text: words }] })
const article: ServerType = defineType('example/article', { content: object({ body: text() }) })
const kept: ServerType = defineType('example/kept', {
  content: object({ body: text() }), history: true, records: { note: {} }
})
const alice: Principal = { kind: 'person', id: 'alice', name: 'Alice' }

let server: QuorumServer | undefined
const clients: Client[] = []

async function start(
  storage: Storage, errors: ErrorContext[], more: Partial<ServerOptions> = {}, typeName = 'example/article'
) {
  server = createServer({
    types: [article, kept],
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
  await server.create('news', 'd-1', typeName, { body: [paragraph('p', 'Calm.')] })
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

describe('what failed to be stored', () => {
  it('a write: the client is let go, comes back and sends it again', async () => {
    const errors: ErrorContext[] = []
    const storage = memory()
    let failures = 1
    const handle = await start({
      ...storage,
      append: (...args) => (failures-- > 0 ? Promise.reject(new Error('The disk is away')) : storage.append(...args))
    }, errors)
    type(handle, 'One. ')
    await expect.poll(() => handle.hasUnsavedChanges, { timeout: 5000 }).toBe(false)
    expect(errors).toContainEqual({ during: 'append', namespace: 'news', id: 'd-1' })
    expect(JSON.stringify((await server!.read('news', 'd-1'))?.json)).toContain('One. Calm.')
  })

  it('a history entry: kept and sealed again, so the chain has no gap', async () => {
    const errors: ErrorContext[] = []
    const storage = memory()
    let failures = 1
    const handle = await start({
      ...storage,
      appendHistory: (...args) =>
        (failures-- > 0 ? Promise.reject(new Error('The disk is away')) : storage.appendHistory(...args))
    }, errors, {}, 'example/kept')
    type(handle, 'One. ')
    await expect.poll(() => handle.hasUnsavedChanges).toBe(false)
    // Sealing what was folded fails once
    await expect(historyOf(server!, 'news', 'd-1')).rejects.toThrow('The disk is away')
    type(handle, 'Two. ')
    await expect.poll(() => handle.hasUnsavedChanges).toBe(false)
    const lines = await historyOf(server!, 'news', 'd-1')
    expect(verifyHistory(lines)).toMatchObject({ ok: true })
    expect(lines).toContain('"to":2')
  })

  it('a record’s history entry: the record stands, stored once', async () => {
    const errors: ErrorContext[] = []
    const storage = memory()
    let fail = false
    await start({
      ...storage,
      appendHistory: (...args) =>
        (fail ? Promise.reject(new Error('The disk is away')) : storage.appendHistory(...args))
    }, errors, {}, 'example/kept')
    fail = true
    const record = await server!.appendRecord('news', 'd-1', { principal: alice }, 'note', { seen: true })
    fail = false
    expect(record.seq).toBe(1)
    expect((await storage.load('news', 'd-1'))?.records).toHaveLength(1)
    expect(errors).toContainEqual({ during: 'history', namespace: 'news', id: 'd-1' })
  })
})
