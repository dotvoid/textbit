// Personal data: what is stored names people by key only, their names are in
// the register and nowhere else, and a person can be erased from it
import { afterEach, describe, expect, it } from 'vitest'
import * as Y from '@y/y'
import type { AddressInfo } from 'node:net'
import { createClient, type Client, type DocumentHandle } from '@dotvoid/y-quorum-client'
import { defineType, object, text, type CommentAnchor } from '@dotvoid/y-quorum-client/model'
import type { PresenceEntry, Principal } from '@dotvoid/y-quorum-client/protocol'
import { PGlite } from '@electric-sql/pglite'
import { createServer, memory, postgres, type QuorumServer, type ServerOptions, type ServerType, type Storage } from '../lib'
import { sqlite } from '../lib/sqlite'
import { historyOf } from './_history'

const paragraph = (id: string, words: string) =>
  ({ id, type: 'base/text', class: 'text', children: [{ text: words }] })

const article: ServerType = defineType('example/article', {
  content: object({ body: text() }),
  records: { note: {} },
  comments: true,
  history: true
})

// The principal says more than anyone else should see
const alice: Principal = { kind: 'person', id: 'alice', name: 'Alice Lindqvist', email: 'alice@example.com' }
const bob: Principal = { kind: 'person', id: 'bob', name: 'Bob Berg', email: 'bob@example.com' }
const people: Record<string, Principal> = { alice, bob }

let server: QuorumServer
let storage: Storage
let url: string
const clients: Client[] = []

async function start(more: Partial<ServerOptions> = {}) {
  storage = memory()
  server = createServer({
    types: [article],
    storage,
    authenticate: (token) => (people[token] ? { principal: people[token], namespaces: ['news'] } : null),
    idle: 60_000,
    ...more
  })
  const http = await server.listen(0)
  url = `ws://localhost:${(http.address() as AddressInfo).port}`
  await server.create('news', 'a-1', 'example/article', { body: [paragraph('p', 'The harbour.')] })
}

async function open(token: string): Promise<DocumentHandle> {
  const client = createClient({ url, token })
  clients.push(client)
  return client.open('news', 'a-1')
}

const until = async (check: () => boolean, timeout = 3000) => {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeout) {
      throw new Error('Never happened')
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const anchor: CommentAnchor = { path: ['body'], block: 'p', offset: 4, quote: 'harbour' }
const decoded = (bytes: Uint8Array | undefined) => (bytes ? new TextDecoder().decode(bytes) : '')

afterEach(async () => {
  clients.splice(0).forEach((client) => client.close())
  await server?.close()
})

describe('what is stored', () => {
  it('names people by key: log, records, versions, comments and history hold no names', async () => {
    await start()
    const handle = await open('alice')
    const body = handle.content.getAttr('body') as Y.Node
    ;(body.get(0) as Y.Node).insert(0, 'Calm. ')
    handle.appendRecord('note', { seen: true })
    const threads = [
      handle.comments.create(anchor, 'Which one?'),
      handle.comments.create(anchor, 'Checked', { agent: 'fact', name: 'Fact checker' })
    ]
    await handle.save('First')
    await until(() => !handle.hasUnsavedChanges)
    await historyOf(server, 'news', 'a-1')
    await server.close()

    // Comments change threads, by id
    const commented = (await storage.log('news', 'a-1')).filter((entry) => entry.layer === 'comments')
    expect(new Set(commented.flatMap((entry) => entry.paths ?? [['?']]).map((path) => path.join('.'))))
      .toEqual(new Set(threads))
    const stored = await storage.load('news', 'a-1')
    const everything = [
      JSON.stringify((await storage.log('news', 'a-1')).map(({ update, ...entry }) => [entry, decoded(update)])),
      JSON.stringify(stored?.records),
      JSON.stringify(stored?.versions),
      JSON.stringify((await storage.history('news', 'a-1')).map(({ payload, ...entry }) => [entry, decoded(payload)])),
      ...Object.values(stored?.checkpoint?.states ?? {}).map(decoded)
    ].join('\n')
    expect(everything).toContain('person:alice')
    expect(everything).not.toMatch(/Alice|Fact checker|example\.com/)
    // The register has the names, the agent's as it claimed it
    expect(await storage.people('news', 'a-1')).toMatchObject({
      'person:alice': { name: 'Alice Lindqvist' },
      'agent:fact': { name: 'Fact checker' }
    })
  })

  it('is shown with names: records and versions by key, comments by name, from the register', async () => {
    await start()
    const writer = await open('alice')
    writer.appendRecord('note', {})
    writer.comments.create(anchor, 'Which one?')
    await writer.save('First')
    await until(() => !writer.hasUnsavedChanges)

    const reader = await open('bob')
    expect(reader.records[0].actor).toBe('person:alice')
    expect(reader.versions.at(-1)?.by).toBe('person:alice')
    expect(reader.people['person:alice']).toEqual({ kind: 'person', id: 'alice', name: 'Alice Lindqvist' })
    expect(reader.comments.threads[0].author.name).toBe('Alice Lindqvist')
  })

  it('tells those with the document open the name of someone new', async () => {
    await start()
    const reader = await open('alice')
    const named: Array<Record<string, unknown>> = []
    reader.on('people', (people) => named.push(people))
    const writer = await open('bob')
    writer.comments.create(anchor, 'Mine')
    await until(() => reader.comments.threads.length === 1 && named.length > 0)
    expect(named[0]).toEqual({ 'person:bob': { kind: 'person', id: 'bob', name: 'Bob Berg' } })
    expect(reader.comments.threads[0].author.name).toBe('Bob Berg')
  })
})

describe('erasing a person', () => {
  it('removes their name everywhere; what they did stays, by key', async () => {
    await start()
    const writer = await open('alice')
    writer.comments.create(anchor, 'Which one?')
    await until(() => !writer.hasUnsavedChanges)

    await server.erasePerson('person:alice')
    expect(await server.people('news', 'a-1')).not.toHaveProperty('person:alice')
    expect(await storage.people('news', 'a-1')).not.toHaveProperty('person:alice')
    const reader = await open('bob')
    expect(reader.people).not.toHaveProperty('person:alice')
    expect(reader.comments.threads[0].author).toEqual({ kind: 'person', id: 'alice', name: 'alice' })
    expect(reader.comments.threads[0].comments[0].body).toBe('Which one?')
  })
})

describe('each storage', () => {
  it.each([
    ['memory', () => memory()],
    ['SQLite', () => sqlite(':memory:')],
    ['Postgres', () => postgres(new PGlite())]
  ] as const)('erases someone from every document’s register in %s', async (_name, make) => {
    const store = make()
    const meta = { type: 'example/article', incarnation: 'i', createdAt: 0 }
    const named = { kind: 'person' as const, id: 'alice', name: 'Alice Lindqvist' }
    const other = { kind: 'person' as const, id: 'bob', name: 'Bob Berg' }
    for (const id of ['a-1', 'a-2']) {
      await store.create('news', id, meta, { states: {} })
      await store.addPeople('news', id, { 'person:alice': named, 'person:bob': other })
    }
    await store.erasePerson('person:alice')
    expect(await store.people('news', 'a-1')).toEqual({ 'person:bob': other })
    expect(await store.people('news', 'a-2')).toEqual({ 'person:bob': other })
    await store.close?.()
  })
})

describe('presence', () => {
  async function seen(more: Partial<ServerOptions>) {
    await start(more)
    const watcher = createClient({ url, token: 'bob' })
    clients.push(watcher)
    const entries: PresenceEntry[][] = []
    watcher.presence('news', (current) => entries.push(current))
    const handle = await open('alice')
    handle.awareness.setLocalState({ cursor: 1 })
    const other = await open('bob')
    await until(() => entries.some((current) => current.some((entry) => entry.principal.id === 'alice')) &&
      [...other.awareness.getStates().values()].some((state) => state.cursor === 1))
    const awareness = [...other.awareness.getStates().values()].find((state) => state.cursor === 1)
    return {
      listed: entries.flat().find((entry) => entry.principal.id === 'alice')?.principal,
      stamped: awareness?.principal
    }
  }

  it('shows someone by name only, by default: nothing else of the principal', async () => {
    const { listed, stamped } = await seen({})
    expect(listed).toEqual({ kind: 'person', id: 'alice', name: 'Alice Lindqvist' })
    expect(stamped).toEqual({ kind: 'person', id: 'alice', name: 'Alice Lindqvist' })
  })

  it('shows what the host chooses', async () => {
    const { listed, stamped } = await seen({ presence: () => ({}) })
    expect(listed).toEqual({ kind: 'person', id: 'alice' })
    expect(stamped).toEqual({ kind: 'person', id: 'alice' })
  })
})
