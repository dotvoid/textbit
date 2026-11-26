// @vitest-environment jsdom
// The client's copies on the device, in a page: kept when it hides, forgotten
// on signing out, and let go of when unused
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'
import { createClient, type Client } from '../lib/client'
import { indexedDb, type LocalStore, type PersonStore } from '../lib/local'
import { rowsOf } from '../lib/docState'
import { startServer, waitFor, type FakeServer } from './fakeServer'

let server: FakeServer
let clients: Client[]
let local: LocalStore

beforeEach(async () => {
  server = await startServer()
  server.doc.get('content').setAttr('title', 'From the server')
  clients = []
  local = indexedDb({ indexedDB: new IDBFactory() })
})

afterEach(async () => {
  await Promise.all(clients.map((client) => client.close()))
  await server.close()
})

function connect(store: LocalStore = local): Client {
  const client = createClient({ url: server.url, token: async () => 'good', grace: 30, local: store, person: 'person:p1' })
  clients.push(client)
  return client
}

const until = async (check: () => Promise<boolean>, timeout = 2000) => {
  const start = Date.now()
  while (!(await check())) {
    if (Date.now() - start > timeout) {
      throw new Error('Timed out')
    }
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe('a page keeping copies', () => {
  it('keeps the copy at once when the page hides, not a while later', async () => {
    const client = connect()
    const handle = await client.open('plans', 'one')
    const person = await local.open('person:p1')
    await until(async () => (await person.read('plans', 'one')).copy !== undefined)
    server.drop()
    await waitFor(() => client.status === 'disconnected')
    handle.content.setAttr('status', 'hidden')
    const changed = Date.now()
    window.dispatchEvent(new Event('pagehide'))
    await until(async () => ((await person.read('plans', 'one')).copy?.writers?.length ?? 0) > 0)
    // Kept now: a change otherwise waits 300 ms before it is kept
    expect(Date.now() - changed).toBeLessThan(100)
  })

  it('forgets everything of the person on signing out, and keeps nothing more', async () => {
    const client = connect()
    const handle = await client.open('plans', 'one')
    const person = await local.open('person:p1')
    await until(async () => (await person.read('plans', 'one')).copy !== undefined)
    person.close()
    await client.forget()
    handle.content.setAttr('status', 'after')
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(handle.saving).not.toBe('kept-here')
    const again = await local.open('person:p1')
    expect(await again.read('plans', 'one')).toEqual({ unsent: [] })
    again.close()
  })

  it('lets go of copies not used within the time given, when a client opens the store', async () => {
    const quick = indexedDb({ indexedDB: new IDBFactory(), unusedFor: 0 })
    const person = await quick.open('person:p1')
    await person.keep('plans', 'old', { type: 'example/plan', incarnation: 'one', states: {}, log: 0 })
    await person.addUnsent({ namespace: 'plans', id: 'busy', kind: 'record', record: { kind: 'k', data: {}, id: 'r' } })
    await person.keep('plans', 'busy', { type: 'example/plan', incarnation: 'one', states: {}, log: 0 })
    await new Promise((resolve) => setTimeout(resolve, 5))
    connect(quick)
    await until(async () => (await person.read('plans', 'old')).copy === undefined)
    // Never one with work not yet stored
    expect((await person.read('plans', 'busy')).copy).toBeDefined()
    person.close()
  })
})

describe('what the review found', () => {
  it('keeps nothing after signing out, through a reconnect and a new document', async () => {
    const client = connect()
    await client.open('plans', 'one')
    await client.forget()
    server.drop()
    await waitFor(() => client.status === 'disconnected')
    await waitFor(() => client.status === 'connected')
    await client.open('plans', 'two')
    await new Promise((resolve) => setTimeout(resolve, 300))
    const person = await local.open('person:p1')
    expect((await person.read('plans', 'two')).copy).toBeUndefined()
    person.close()
  })

  it('keeps a copy once a burst of typing pauses, not over and over during it', async () => {
    let keeps = 0
    const counting: LocalStore = {
      ...local,
      open: async (person) => {
        const store: PersonStore = await local.open(person)
        return { ...store, keep: (...args) => (keeps++, store.keep(...args)) }
      }
    }
    const client = connect(counting)
    const handle = await client.open('plans', 'one')
    await new Promise((resolve) => setTimeout(resolve, 50))
    const before = keeps
    for (let i = 0; i < 12; i++) {
      handle.content.setAttr('status', `typing ${i}`)
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    // 1.2 seconds of typing: kept once at most, as the burst reached its limit
    expect(keeps - before).toBeLessThanOrEqual(1)
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(keeps - before).toBeGreaterThanOrEqual(1)
    // Nothing new since: a hidden page writes nothing
    const settled = keeps
    window.dispatchEvent(new Event('pagehide'))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(keeps).toBe(settled)
  })

  it('hands back a layer’s rows, never another layer’s nor a record waiting on its own', () => {
    const rows = [
      { key: 1, layer: 'content' as const },
      { key: 2, layer: 'comments' as const },
      { key: 3, record: 'r-1' }
    ]
    expect(rowsOf(rows, { layer: 'content' }).map((row) => row.key)).toEqual([1])
    expect(rowsOf(rows, { record: 'r-1' }).map((row) => row.key)).toEqual([3])
  })
})
