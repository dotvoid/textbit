// What is not stored yet: waiting for it, being told of it, and never losing
// it by letting go of a document or closing the client
import { afterEach, describe, expect, it } from 'vitest'
import * as Y from '@y/y'
import type { AddressInfo } from 'node:net'
import { createClient, type Client, type DocumentHandle } from '@dotvoid/y-quorum-client'
import type { Principal } from '@dotvoid/y-quorum-client/protocol'
import { defineType, object, text } from '@dotvoid/y-quorum-client/model'
import { createServer, memory, type QuorumServer, type ServerType, type Storage } from '../lib'

const memo: ServerType = defineType('example/memo', {
  content: object({ title: text() }),
  records: { 'memo.checked': {} }
})
const people: Record<string, Principal> = {
  alice: { kind: 'person', id: 'alice', name: 'Alice' },
  bob: { kind: 'person', id: 'bob', name: 'Bob' }
}
const paragraph = (id: string, words: string) =>
  ({ id, type: 'base/text', class: 'text', children: [{ text: words }] })

let server: QuorumServer
let storage: Storage
let url: string
const clients: Client[] = []

async function start() {
  storage = memory()
  server = createServer({
    types: [memo],
    storage,
    authenticate: (token) => ({ principal: people[token], namespaces: ['news'] }),
    authorize: ({ principal }) => (principal.id === 'alice' ? ['editor'] : ['reader']),
    idle: 60_000
  })
  url = `ws://localhost:${((await server.listen(0)).address() as AddressInfo).port}`
  await server.create('news', 'm-1', 'example/memo', { title: [paragraph('t', 'Harbour')] })
}

async function open(token: string) {
  // A token function, so a client sent off comes back
  const client = createClient({ url, token: () => token, grace: 20 })
  clients.push(client)
  return { client, handle: await client.open('news', 'm-1') }
}

const type = (handle: DocumentHandle, words: string) =>
  ((handle.content.getAttr('title') as Y.Node).get(0) as Y.Node).insert(0, words)
const title = async () => {
  const json = (await server.read('news', 'm-1'))?.json as { title: Array<{ children: Array<{ text: string }> }> }
  return json.title[0].children[0].text
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()))
  await server.close()
})

describe('flush', () => {
  it('resolves once what was written is stored, and at once when nothing waits', async () => {
    await start()
    const { handle } = await open('alice')
    expect(await handle.flush()).toBe(handle.log || undefined)
    type(handle, 'Cold. ')
    expect(handle.hasUnsavedChanges).toBe(true)
    const log = await handle.flush()
    expect(log).toBeGreaterThan(0)
    expect(handle.hasUnsavedChanges).toBe(false)
    expect(await title()).toBe('Cold. Harbour')
  })

  it('rejects when the server refuses what waits, where `saved` would never come', async () => {
    await start()
    const { handle } = await open('bob')
    type(handle, 'Mine. ')
    await expect(handle.flush()).rejects.toMatchObject({ code: 'not-allowed' })
  })

  it('waits for records too', async () => {
    await start()
    const { handle } = await open('alice')
    handle.appendRecord('memo.checked', { ok: true })
    expect(handle.hasUnsavedChanges).toBe(true)
    await handle.flush()
    expect((await storage.load('news', 'm-1'))?.records.map((record) => record.kind))
      .toEqual(['memo.checked'])
  })
})

describe('a record tied to its content', () => {
  it('is stored at the position it names, and refused once the document moved on', async () => {
    await start()
    const { handle } = await open('alice')
    type(handle, 'Winter ')
    await handle.flush()
    const seen = handle.log
    handle.appendRecord('memo.checked', { ok: true }, { ifSeq: seen })
    await handle.flush()
    expect((await storage.load('news', 'm-1'))?.records).toMatchObject([{ kind: 'memo.checked', logSeq: seen }])

    // Someone else writes before the next approval arrives
    await server.transact('news', 'm-1', { principal: people.alice }, (content) =>
      ((content.getAttr('title') as Y.Node).get(0) as Y.Node).insert(0, 'Late '))
    const refused: Array<{ code: string, record?: { kind: string } }> = []
    handle.on('rejected', (rejection) => refused.push(rejection))
    handle.appendRecord('memo.checked', { ok: false }, { ifSeq: seen })
    await expect(handle.flush()).rejects.toMatchObject({ code: 'conflict' })
    expect(refused).toMatchObject([{ code: 'conflict', record: { kind: 'memo.checked' } }])
    expect((await storage.load('news', 'm-1'))?.records).toHaveLength(1)
  })
})

describe('synced', () => {
  it('means in step with the server: through a write, a lost connection and coming back', async () => {
    await start()
    const { client, handle } = await open('alice')
    const told: boolean[] = []
    handle.on('synced', (now) => told.push(now))
    expect(handle.synced).toBe(true)

    type(handle, 'Cold. ')
    expect(handle.synced).toBe(false)
    await handle.flush()
    expect(handle.synced).toBe(true)

    server.disconnect('person:alice')
    await expect.poll(() => client.status).not.toBe('connected')
    expect(handle.synced).toBe(false)
    // Offline, a change waits; back, it is sent and stored, and only then in step
    type(handle, 'Very. ')
    await expect.poll(() => handle.synced, { timeout: 3000 }).toBe(true)
    expect(await title()).toBe('Very. Cold. Harbour')
    expect(told).toEqual([false, true, false, true])
  })
})

describe('the app is told', () => {
  it('when something waits, and the client says which documents', async () => {
    await start()
    const { client, handle } = await open('alice')
    const told: string[] = []
    handle.on('unsaved', () => told.push('unsaved'))
    handle.on('saved', () => told.push('saved'))
    type(handle, 'Cold. ')
    type(handle, 'Very. ')
    expect(client.hasUnsavedChanges).toBe(true)
    expect(client.unsaved()).toEqual([{ namespace: 'news', id: 'm-1' }])
    await handle.flush()
    expect(told).toEqual(['unsaved', 'saved'])
    expect(client.unsaved()).toEqual([])
  })
})

describe('nothing is lost', () => {
  it('a record made offline and let go is stored once the connection is back', async () => {
    await start()
    const { client, handle } = await open('alice')
    server.disconnect('person:alice')
    await expect.poll(() => client.status).not.toBe('connected')
    handle.appendRecord('memo.checked', { ok: true })
    handle.release()
    // Past the grace period, the document is kept until the record is stored
    expect(client.unsaved()).toEqual([{ namespace: 'news', id: 'm-1' }])
    await expect.poll(async () => (await storage.load('news', 'm-1'))?.records.length, { timeout: 3000 })
      .toBe(1)
    await expect.poll(() => client.unsaved()).toEqual([])
  })

  it('hands back what was never stored when the document turns out gone', async () => {
    await start()
    const { client, handle } = await open('alice')
    server.disconnect('person:alice')
    await expect.poll(() => client.status).not.toBe('connected')
    type(handle, 'Offline. ')
    await server.delete('news', 'm-1')
    const told: string[] = []
    handle.on('rejected', ({ updates }) => told.push(`rejected ${updates.length}`))
    handle.on('closed', ({ code }) => told.push(`closed ${code}`))
    await expect.poll(() => told, { timeout: 3000 }).toEqual(['rejected 1', 'closed not-found'])
  })

  it('opens once the server can again, after it said it could not', async () => {
    let failing = true
    storage = memory()
    server = createServer({
      types: [memo],
      storage,
      authenticate: (token) => ({ principal: people[token], namespaces: ['news'] }),
      authorize: () => {
        if (failing) {
          throw new Error('The directory is away')
        }
        return ['editor']
      }
    })
    url = `ws://localhost:${((await server.listen(0)).address() as AddressInfo).port}`
    await server.create('news', 'm-1', 'example/memo', { title: [paragraph('t', 'Harbour')] })
    const client = createClient({ url, token: 'alice' })
    clients.push(client)
    const opening = client.open('news', 'm-1')
    await new Promise((resolve) => setTimeout(resolve, 300))
    failing = false
    await expect(opening).resolves.toBeDefined()
  })

  it('stores a paste larger than a frame, sent in parts', async () => {
    storage = memory()
    server = createServer({
      types: [memo],
      storage,
      authenticate: (token) => ({ principal: people[token], namespaces: ['news'] }),
      authorize: () => ['editor'],
      limits: { frame: 64 * 1024 }
    })
    url = `ws://localhost:${((await server.listen(0)).address() as AddressInfo).port}`
    await server.create('news', 'm-1', 'example/memo', { title: [paragraph('t', 'Harbour')] })
    const { handle } = await open('alice')
    const long = 'Long. '.repeat(50_000)
    type(handle, long)
    await handle.flush()
    expect((await title()).length).toBe(long.length + 'Harbour'.length)
  })

  it('connects at once with a new token, after the old one was refused', async () => {
    let valid = 'first'
    storage = memory()
    server = createServer({
      types: [memo],
      storage,
      authenticate: (token) => (token === valid ? { principal: people.alice, namespaces: ['news'] } : null)
    })
    url = `ws://localhost:${((await server.listen(0)).address() as AddressInfo).port}`
    let current = 'first'
    const client = createClient({ url, token: () => current })
    clients.push(client)
    await client.ready
    valid = 'second'
    server.disconnect('person:alice')
    await expect.poll(() => client.status).toBe('unauthenticated')
    current = 'second'
    const asked = Date.now()
    client.setToken(() => current)
    await expect.poll(() => client.status, { timeout: 1000 }).toBe('connected')
    expect(Date.now() - asked).toBeLessThan(900)
  })

  it('closing with flush stores what waits first', async () => {
    await start()
    const { client, handle } = await open('alice')
    type(handle, 'Cold. ')
    await client.close({ flush: true })
    expect(client.status).toBe('closed')
    expect(await title()).toBe('Cold. Harbour')
  })
})
