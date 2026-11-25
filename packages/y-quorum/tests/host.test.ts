// A host given documents as JSON: what it is given, deleting, and that JSON is only an export
// through other storage wrapped around it
import { afterEach, describe, expect, it } from 'vitest'
import * as Y from '@y/y'
import type { AddressInfo } from 'node:net'
import { createClient, type Client } from '@dotvoid/y-quorum-client'
import { defineType, object, text } from '@dotvoid/y-quorum-client/model'
import type { Principal } from '@dotvoid/y-quorum-client/protocol'
import {
  createServer, host, memory, s3, type HostDocument, type HostStore, type HostVersion, type QuorumServer,
  type S3Bucket, type ServerType, type Storage
} from '../lib'

const paragraph = (id: string, words: string) =>
  ({ id, type: 'base/text', class: 'text', children: [{ text: words }] })
const article: ServerType = defineType('example/article', { content: object({ body: text() }) })
const alice: Principal = { kind: 'person', id: 'alice', name: 'Alice' }

let server: QuorumServer | undefined
let url = ''
const clients: Client[] = []

// A host's store in a Map, keeping the version beside each document
function kept() {
  const documents = new Map<string, { document: HostDocument, version: HostVersion }>()
  const store: HostStore = {
    store: async (_namespace, id, document, version) => {
      documents.set(id, { document, version })
    },
    delete: async (_namespace, id) => {
      for (const key of [...documents.keys()]) {
        if (id === undefined || key === id) {
          documents.delete(key)
        }
      }
    }
  }
  return { documents, store }
}

async function start(storage: Storage, idle = 60_000) {
  server = createServer({
    types: [article],
    storage,
    authenticate: () => ({ principal: alice, namespaces: ['news'] }),
    settleAfter: 20,
    idle
  })
  url = `ws://localhost:${((await server.listen(0)).address() as AddressInfo).port}`
  return server
}

async function open(id: string) {
  const client = createClient({ url, token: 'alice', grace: 20 })
  clients.push(client)
  return { client, handle: await client.open('news', id) }
}

const type = (handle: { doc: Y.Doc }, words: string) =>
  ((handle.doc.get('content').getAttr('body') as Y.Node).get(0) as Y.Node).insert(0, words)

afterEach(async () => {
  clients.splice(0).forEach((client) => client.close())
  await server?.close().catch(() => undefined)
  server = undefined
})

describe('what the host is given', () => {
  it('the document while writes keep coming, not only once they stop', async () => {
    const { documents, store } = kept()
    const quorum = await start(host(store, { cache: memory() }))
    await quorum.create('news', 'steady', 'example/article', { body: [paragraph('p', 'Harbour')] })
    const service = { principal: { kind: 'service' as const, id: 'feed', name: 'Feed' } }
    // A write every 10 ms for a second, each sooner than the 20 ms settling waits
    const until = Date.now() + 1000
    while (Date.now() < until && !documents.has('steady')) {
      await quorum.transact('news', 'steady', service, (content) =>
        ((content.getAttr('body') as Y.Node).get(0) as Y.Node).insert(0, 'x'))
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(documents.has('steady')).toBe(true)
  })

  it('the log position and incarnation the JSON is at', async () => {
    const { documents, store } = kept()
    const server = await start(host(store, { cache: memory() }))
    await server.create('news', 'h-1', 'example/article', { body: [paragraph('p', 'Calm.')] })
    const { handle } = await open('h-1')
    type(handle, 'One. ')
    await expect.poll(() => documents.get('h-1')?.version.seq).toBe(1)
    type(handle, 'Two. ')
    await expect.poll(() => documents.get('h-1')?.version.seq).toBe(2)
    expect(documents.get('h-1')?.version.incarnation).toBe((await server.read('news', 'h-1'))?.incarnation)
  })
})

describe('costs', () => {
  it('a document opened only to read is stored again nowhere', async () => {
    const { documents, store } = kept()
    let stores = 0
    let checkpoints = 0
    const cache = memory()
    const counted: Storage = {
      ...cache,
      checkpoint: async (...args: Parameters<Storage['checkpoint']>) => {
        checkpoints++
        return cache.checkpoint(...args)
      }
    }
    const server = await start(host({ ...store, store: async (...args) => {
      stores++
      await store.store(...args)
    } }, { cache: counted }), 20)
    await server.create('news', 'h-6', 'example/article', { body: [paragraph('p', 'Calm.')] })
    const { handle } = await open('h-6')
    type(handle, 'Very ')
    await expect.poll(() => documents.has('h-6')).toBe(true)
    handle.release()
    await expect.poll(() => checkpoints, { timeout: 3000 }).toBeGreaterThan(0)
    const [before, beforeStores] = [checkpoints, stores]
    // Opened again, read, let go: nothing to store
    const again = await open('h-6')
    again.handle.release()
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect([checkpoints, stores]).toEqual([before, beforeStores])
  })

  it('a slow host holds up no one’s writes', async () => {
    const { store } = kept()
    let release = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const server = await start(host({ ...store, store: async (...args) => {
      await gate
      await store.store(...args)
    } }, { cache: memory() }))
    await server.create('news', 'h-7', 'example/article', { body: [paragraph('p', 'Calm.')] })
    const { handle } = await open('h-7')
    type(handle, 'Very ')
    await handle.flush()
    // Settling has started and hangs; writes still go through
    await new Promise((resolve) => setTimeout(resolve, 100))
    type(handle, 'Still ')
    await expect(handle.flush()).resolves.toBeGreaterThan(0)
    release()
  })

  it('catches the host up after a crash, without anyone writing', async () => {
    const { documents, store } = kept()
    const cache = memory()
    const first = createServer({
      types: [article],
      storage: host(store, { cache }),
      authenticate: () => ({ principal: alice, namespaces: ['news'] }),
      settleAfter: 60_000
    })
    await first.create('news', 'h-8', 'example/article', { body: [paragraph('p', 'Calm.')] })
    await first.transact('news', 'h-8', { principal: alice }, (content) =>
      ((content.getAttr('body') as Y.Node).get(0) as Y.Node).insert(0, 'Very '))
    // The process dies before the JSON went: nothing closes it
    documents.clear()
    await start(host(store, { cache: { ...cache, close: undefined } }))
    await server!.read('news', 'h-8')
    await expect.poll(() => JSON.stringify(documents.get('h-8')?.document.content), { timeout: 3000 })
      .toContain('Very Calm.')
  })
})

describe('deleting', () => {
  it('deletes the host’s JSON too', async () => {
    const { documents, store } = kept()
    const server = await start(host(store, { cache: memory() }))
    await server.create('news', 'h-2', 'example/article', { body: [paragraph('p', 'Calm.')] })
    const { handle } = await open('h-2')
    type(handle, 'Very ')
    await expect.poll(() => documents.has('h-2')).toBe(true)
    await server.delete('news', 'h-2')
    expect(documents.has('h-2')).toBe(false)
    expect(await server.read('news', 'h-2')).toBeUndefined()
  })

  it('passes on who deleted it', async () => {
    const { store } = kept()
    const cache = memory()
    const by: Array<string | undefined> = []
    const server = await start(host(store, {
      cache: { ...cache, delete: (namespace, id, who) => (by.push(who), cache.delete(namespace, id, who)) }
    }))
    await server.create('news', 'h-9', 'example/article', { body: [paragraph('p', 'Calm.')] })
    await server.delete('news', 'h-9', { principal: alice })
    expect(by).toEqual(['person:alice'])
  })

  it('lets an unload under way store first, then deletes what it stored', async () => {
    const { documents, store } = kept()
    let release = () => {}
    let storing = false
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const slow: HostStore = {
      ...store,
      store: async (...args) => {
        storing = true
        await gate
        await store.store(...args)
      }
    }
    const server = await start(host(slow, { cache: memory() }), 20)
    await server.create('news', 'h-3', 'example/article', { body: [paragraph('p', 'Calm.')] })
    const { client } = await open('h-3')
    client.close()
    await expect.poll(() => storing).toBe(true)
    const deleting = server.delete('news', 'h-3')
    release()
    await deleting
    expect(documents.has('h-3')).toBe(false)
  })
})

describe('the JSON', () => {
  it('is never read back: a document the storage lacks stays missing, whatever JSON the host has', async () => {
    const { documents, store } = kept()
    documents.set('h-4', {
      document: { type: 'example/article', content: { body: [paragraph('p', 'Only JSON.')] } },
      version: { seq: 3, incarnation: 'gone' }
    })
    const server = await start(host(store, { cache: memory() }))
    expect(await server.read('news', 'h-4')).toBeUndefined()
  })

  it('reaches the host with s3 wrapped around host', async () => {
    const { documents, store } = kept()
    const objects = new Map<string, Uint8Array>()
    const bucket: S3Bucket = {
      put: async (key, body) => void objects.set(key, body),
      get: async (key) => objects.get(key),
      delete: async (prefix) => [...objects.keys()].filter((key) => key.startsWith(prefix))
        .forEach((key) => objects.delete(key))
    }
    const server = await start(s3(host(store, { cache: memory() }), bucket))
    await server.create('news', 'h-5', 'example/article', { body: [paragraph('p', 'Calm.')] })
    const { handle } = await open('h-5')
    type(handle, 'Very ')
    await expect.poll(() => JSON.stringify(documents.get('h-5')?.document.content)).toContain('Very Calm.')
  })
})
