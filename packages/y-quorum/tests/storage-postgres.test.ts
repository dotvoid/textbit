// The Postgres adapter against PGlite, Postgres in this process: the same
// round trips the memory and SQLite adapters make, leases and fencing, and a
// server writing through it and a second server reading it back
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import type { AddressInfo } from 'node:net'
import * as Y from '@y/y'
import { Node, Transforms } from 'slate'
import { createClient, type Client } from '@dotvoid/y-quorum-client'
import { defineType, object, text } from '@dotvoid/y-quorum-client/model'
import type { DocumentRecord, Principal, VersionInfo } from '@dotvoid/y-quorum-client/protocol'
import { createTextbitEditor } from '@dotvoid/textbit/headless'
import {
  createServer, postgres, postgresSchema, POSTGRES_SCHEMA_VERSION, StaleLease,
  type ActorKeys, type HistoryEntry, type LogEntry, type QuorumServer, type ServerType, type Storage
} from '../lib'

const alice: Principal = { kind: 'person', id: 'alice', name: 'Alice' }
const actor: ActorKeys = { by: 'person:alice' }
const meta = { type: 'example/article', incarnation: 'i-1', createdAt: 1_700_000_000_000 }
const bytes = (...values: number[]) => new Uint8Array(values)
const entry = (seq: number, layer: LogEntry['layer'] = 'content'): LogEntry =>
  ({ seq, at: 1_700_000_000_000 + seq, layer, actor, update: bytes(seq, 1, 2) })
const historyEntry = (seq: number, to: number, payload?: Uint8Array): HistoryEntry => ({
  doc: 'news/a', seq, from: to, to, layer: 'content', at: 1, until: 2, actor: { by: 'person:alice' }, kind: 'edit',
  ...(payload ? { payload } : {}),
  payloadHash: `p${seq}`, prevHash: `h${seq - 1}`, hash: `h${seq}`
})
const version = (id: string, seq: number): VersionInfo =>
  ({ id, seq, at: seq, by: 'person:alice', kind: 'saved' })
const node = (id: string) => ({ id, address: `ws://${id}:1234`, instance: `${id}-1` })
const lease = (holder: string) => storage.lease!('news', 'a', node(holder), 60_000)

let pg: PGlite
let storage: Storage

// PGlite starts a whole Postgres in WebAssembly: slow when every package's tests run at once
vi.setConfig({ testTimeout: 30_000 })

beforeEach(() => {
  pg = new PGlite()
  storage = postgres(pg)
})

afterEach(async () => {
  await pg.close()
})

describe('postgres storage', () => {
  it('creates and loads a document, and refuses to create it twice', async () => {
    expect(await storage.load('news', 'a')).toBeUndefined()
    await storage.create('news', 'a', meta, {
      states: { content: bytes(1), comments: bytes(2) },
      attributions: { content: bytes(3) },
      reviewed: bytes(4)
    })
    const loaded = await storage.load('news', 'a')
    expect(loaded).toEqual({
      meta: { ...meta, updatedAt: meta.createdAt },
      checkpoint: {
        seq: 0,
        states: { content: bytes(1), comments: bytes(2) },
        attributions: { content: bytes(3) },
          reviewed: bytes(4)
      },
      entries: [],
      records: [],
      versions: []
    })
    expect(await storage.create('news', 'a', meta, { states: { content: bytes(9) } })).toBe('exists')
    expect((await storage.load('news', 'a'))?.checkpoint?.states.content).toEqual(bytes(1))
  })

  it('appends to the log and reads it from a position', async () => {
    await storage.create('news', 'a', meta, { states: { content: bytes(1) } })
    await storage.append('news', 'a', [entry(1), entry(2, 'comments')], undefined)
    await storage.append('news', 'a', [entry(3)], undefined)
    const all = [entry(1), entry(2, 'comments'), entry(3)]
    expect(await storage.log('news', 'a')).toEqual(all)
    expect(await storage.log('news', 'a', 2)).toEqual([entry(3)])
    expect((await storage.load('news', 'a'))?.entries).toEqual(all)
  })

  it('loads the latest checkpoint and only the log after it, the log kept whole', async () => {
    await storage.create('news', 'a', meta, {
      states: { content: bytes(1), comments: bytes(2) },
      attributions: { comments: bytes(5) }
    })
    await storage.append('news', 'a', [entry(1), entry(2), entry(3)], undefined)
    await storage.checkpoint('news', 'a', { states: { content: bytes(7) }, reviewed: bytes(8) }, 2, undefined)
    const loaded = await storage.load('news', 'a')
    // What the new checkpoint leaves out is gone, as in the memory adapter
    expect(loaded?.checkpoint).toEqual({ seq: 2, states: { content: bytes(7) }, reviewed: bytes(8) })
    expect(loaded?.entries).toEqual([entry(3)])
    expect(await storage.log('news', 'a')).toHaveLength(3)
  })

  it('keeps records, with and without whom they were for', async () => {
    await storage.create('news', 'a', meta, { states: { content: bytes(1) } })
    const records: DocumentRecord[] = [
      { seq: 1, logSeq: 0, kind: 'status.changed', at: 5, actor: 'person:alice', data: { to: 'done' } },
      { seq: 2, logSeq: 0, kind: 'note', at: 6, actor: 'agent:copy', onBehalfOf: 'person:alice', data: 'plain' }
    ]
    for (const record of records) {
      await storage.appendRecord('news', 'a', record, undefined)
    }
    expect((await storage.load('news', 'a'))?.records).toEqual(records)
  })

  it('keeps versions in order, and their states', async () => {
    await storage.create('news', 'a', meta, { states: { content: bytes(1) } })
    await storage.addVersion('news', 'a', version('v2', 4), bytes(4), undefined)
    await storage.addVersion('news', 'a', version('v1', 0), bytes(0), undefined)
    await storage.addVersion('news', 'a', version('v3', 4), bytes(5), undefined)
    const versions = (await storage.load('news', 'a'))?.versions
    expect(versions?.map(({ id }) => id)).toEqual(['v1', 'v2', 'v3'])
    expect(await storage.versionState('news', 'a', 'v3')).toEqual(bytes(5))
    expect(await storage.versionState('news', 'a', 'none')).toBeUndefined()
  })

  it('keeps the history, and its head with the last log position it folds', async () => {
    await storage.create('news', 'a', meta, { states: { content: bytes(1) } })
    expect((await storage.load('news', 'a'))?.historyHead).toBeUndefined()
    const entries = [historyEntry(1, 3, bytes(9)), historyEntry(2, 7)]
    await storage.appendHistory('news', 'a', entries, undefined)
    expect(await storage.history('news', 'a')).toEqual(entries)
    expect(await storage.history('news', 'a', 1)).toEqual([historyEntry(2, 7)])
    expect(await storage.history('news', 'a', 0, 1)).toEqual([entries[0]])
    expect((await storage.load('news', 'a'))?.historyHead).toEqual({ seq: 2, hash: 'h2', to: 7 })
  })

  it('claims client ids for one principal, and tells who holds one without claiming', async () => {
    await storage.create('news', 'a', meta, { states: { content: bytes(1) } })
    expect(await storage.clientHolder?.('news', 'a', 42)).toBeUndefined()
    expect(await storage.claimClient('news', 'a', 42, 'alice')).toBe(true)
    expect(await storage.claimClient('news', 'a', 42, 'alice')).toBe(true)
    expect(await storage.claimClient('news', 'a', 42, 'bob')).toBe(false)
    expect(await storage.clientHolder?.('news', 'a', 42)).toBe('alice')
    expect(await storage.clientHolder?.('news', 'a', 43)).toBeUndefined()
  })

  it('leases a document to one node, keeps it for it, and hands it over when it runs out', async () => {
    const first = await storage.lease!('news', 'a', node('n1'), 60_000)
    expect(first).toMatchObject({ holder: 'n1', address: 'ws://n1:1234', epoch: 1 })
    expect(first.until).toBeGreaterThan(Date.now() + 50_000)

    const kept = await storage.lease!('news', 'a', node('n1'), 120_000)
    expect(kept).toMatchObject({ holder: 'n1', epoch: 1 })
    expect(kept.until).toBeGreaterThan(first.until)

    const refused = await storage.lease!('news', 'a', node('n2'), 60_000)
    expect(refused).toEqual(kept)

    await storage.lease!('news', 'a', node('n1'), 20)
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(await lease('n2'))
      .toMatchObject({ holder: 'n2', address: 'ws://n2:1234', epoch: 2 })
    expect(await lease('n1')).toMatchObject({ holder: 'n2', epoch: 2 })
  })

  it('keeps the epoch of a node that asks again once run out, when nobody took it meanwhile', async () => {
    await storage.lease!('news', 'a', node('n1'), 20)
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(await lease('n1')).toMatchObject({ holder: 'n1', epoch: 1 })
  })

  it('keeps nothing written beside a document once it is deleted', async () => {
    await storage.create('news', 'a', meta, { states: { content: bytes(1) } })
    await storage.delete('news', 'a')
    await storage.appendHistory('news', 'a', [historyEntry(1, 1)], undefined)
    await storage.addVersion('news', 'a', version('v', 1), bytes(2), undefined)
    await storage.appendRecord('news', 'a', { seq: 1, logSeq: 0, kind: 'k', at: 0, actor: 'person:alice', data: {} }, undefined)
    expect(await storage.claimClient('news', 'a', 7, 'alice')).toBe(false)
    await storage.addPeople('news', 'a', { 'person:alice': alice })
    // Nor is the id used again
    expect(await storage.create('news', 'a', meta, { states: { content: bytes(1) } })).toBe('deleted')
    expect(await storage.load('news', 'a')).toBeUndefined()
    expect(await storage.history('news', 'a')).toEqual([])
    expect(await storage.people('news', 'a')).toEqual({})
  })

  it('lets a released lease be taken at once, with a higher epoch', async () => {
    await lease('n1')
    await storage.releaseLease!('news', 'a', 'n2')
    expect(await lease('n2')).toMatchObject({ holder: 'n1', epoch: 1 })
    await storage.releaseLease!('news', 'a', 'n1')
    expect(await lease('n2')).toMatchObject({ holder: 'n2', epoch: 2 })
  })

  it('refuses an append from a node whose lease has passed on, and writes nothing of it', async () => {
    await storage.create('news', 'a', meta, { states: { content: bytes(1) } })
    const { epoch } = await storage.lease!('news', 'a', node('n1'), 60_000)
    await storage.append('news', 'a', [entry(1)], epoch)
    await storage.releaseLease!('news', 'a', 'n1')
    const taken = await storage.lease!('news', 'a', node('n2'), 60_000)
    await expect(storage.append('news', 'a', [entry(2), entry(3)], epoch))
      .rejects.toBeInstanceOf(StaleLease)
    await storage.append('news', 'a', [entry(2)], taken.epoch)
    expect(await storage.log('news', 'a')).toEqual([entry(1), entry(2)])
  })

  it('fences what is written beside the log as it fences the log', async () => {
    await storage.create('news', 'a', meta, { states: { content: bytes(1) } })
    const old = await lease('n1')
    await storage.releaseLease!('news', 'a', 'n1')
    const taken = await lease('n2')
    const record = { seq: 1, logSeq: 0, kind: 'note', at: 1, actor: 'person:alice', data: null }
    const writes = (epoch: number) => [
      () => storage.appendHistory('news', 'a', [historyEntry(1, 0)], epoch),
      () => storage.addVersion('news', 'a', version('v', 0), bytes(7), epoch),
      () => storage.appendRecord('news', 'a', record, epoch),
      () => storage.checkpoint('news', 'a', { states: { content: bytes(9) } }, 5, epoch)
    ]
    for (const write of writes(old.epoch)) {
      await expect(write()).rejects.toBeInstanceOf(StaleLease)
    }
    expect(await storage.history('news', 'a')).toEqual([])
    expect(await storage.versionState('news', 'a', 'v')).toBeUndefined()
    expect((await storage.load('news', 'a'))!.checkpoint).toMatchObject({ seq: 0, states: { content: bytes(1) } })
    for (const write of writes(taken.epoch)) {
      await write()
    }
    expect(await storage.history('news', 'a')).toHaveLength(1)
    expect(await storage.versionState('news', 'a', 'v')).toEqual(bytes(7))
    expect((await storage.load('news', 'a'))!.checkpoint).toMatchObject({ seq: 5, states: { content: bytes(9) } })
  })

  it('deletes a document, or a whole namespace, and nothing else', async () => {
    for (const [namespace, id] of [['news', 'a'], ['news', 'b'], ['sport', 'a']]) {
      const states = { content: bytes(1), comments: bytes(2) }
      await storage.create(namespace, id, meta, { states })
      await storage.append(namespace, id, [entry(1)], undefined)
      const record = { seq: 1, logSeq: 0, kind: 'k', at: 1, actor: 'person:alice', data: null }
      await storage.appendRecord(namespace, id, record, undefined)
      await storage.addVersion(namespace, id, version('v1', 1), bytes(1), undefined)
      await storage.appendHistory(namespace, id, [historyEntry(1, 1)], undefined)
      await storage.claimClient(namespace, id, 1, 'alice')
      await storage.lease!(namespace, id, node('n1'), 60_000)
    }
    await storage.delete('news', 'a')
    expect(await storage.load('news', 'a')).toBeUndefined()
    expect(await storage.log('news', 'a')).toEqual([])
    expect(await storage.clientHolder?.('news', 'a', 1)).toBeUndefined()
    expect(await storage.load('news', 'b')).toBeDefined()

    await storage.delete('news')
    expect(await storage.load('news', 'b')).toBeUndefined()
    expect(await storage.versionState('news', 'b', 'v1')).toBeUndefined()
    expect(await storage.history('news', 'b')).toEqual([])
    const kept = await storage.load('sport', 'a')
    expect(kept?.entries).toEqual([entry(1)])
    expect(kept?.records).toHaveLength(1)
    expect(kept?.versions).toHaveLength(1)
  })

  it('places each row in one stream across documents, by transaction, and keeps paths and logSeq', async () => {
    const stream = async () => (await pg.query<{ kind: string, id: string, tx: string, safe: boolean }>(
      `SELECT kind, id, tx::text AS tx, tx < pg_snapshot_xmin(pg_current_snapshot()) AS safe FROM (
        SELECT 'created' AS kind, id, position, tx FROM y_quorum.documents
        UNION ALL SELECT 'log', id, position, tx FROM y_quorum.log
        UNION ALL SELECT 'record', id, position, tx FROM y_quorum.records
        UNION ALL SELECT 'version', id, position, tx FROM y_quorum.versions
        UNION ALL SELECT 'deleted', id, position, tx FROM y_quorum.deleted
      ) AS rows ORDER BY tx, position`)).rows
    await storage.create('news', 'a', meta, { states: { content: bytes(1) } })
    await storage.create('news', 'b', meta, { states: { content: bytes(1) } })
    const record: DocumentRecord = { seq: 1, logSeq: 1, kind: 'k', at: 1, actor: 'person:alice', data: null }
    await storage.append('news', 'a', [{ ...entry(1), paths: [['title'], ['items', '#x']] }], undefined, [record])
    await storage.append('news', 'a', [entry(2)], undefined)
    await storage.addVersion('news', 'b', version('v', 0), bytes(1), undefined)
    expect((await storage.log('news', 'a')).map((logged) => logged.paths))
      .toEqual([[['title'], ['items', '#x']], undefined])
    expect((await storage.load('news', 'a'))?.records).toEqual([record])

    await storage.delete('news', 'a')
    const rows = await stream()
    // A delete is in the stream, after what it deleted; its rows are gone
    expect(rows.map((row) => [row.kind, row.id])).toEqual([['created', 'b'], ['version', 'b'], ['deleted', 'a']])
    expect(rows.every((row) => row.safe)).toBe(true)
    const [gone] = (await pg.query<{ incarnation: string }>('SELECT incarnation FROM y_quorum.deleted')).rows
    expect(gone.incarnation).toBe(meta.incarnation)
  })

  it('writes a change and its records in one transaction of the stream', async () => {
    await storage.create('news', 'a', meta, { states: { content: bytes(1) } })
    const record: DocumentRecord = { seq: 1, logSeq: 1, kind: 'k', at: 1, actor: 'person:alice', data: null }
    await storage.append('news', 'a', [entry(1)], undefined, [record])
    const rows = (await pg.query<{ tx: string }>(
      'SELECT tx::text AS tx FROM y_quorum.log UNION ALL SELECT tx::text FROM y_quorum.records')).rows
    expect(new Set(rows.map((row) => row.tx)).size).toBe(1)
  })

  it('ends a deleted document’s lease: its holder writes nothing more', async () => {
    await storage.create('news', 'a', meta, { states: { content: bytes(1) } })
    const held = await lease('n1')
    expect(await storage.leaseOf!('news', 'a')).toMatchObject({ holder: 'n1', epoch: held.epoch })
    await storage.delete('news', 'a')
    // Renewing finds it taken again with a new epoch, not the old one kept
    const renewed = await lease('n1')
    expect(renewed.epoch).toBeGreaterThan(held.epoch)
    await expect(storage.append('news', 'a', [entry(1)], held.epoch))
      .rejects.toBeInstanceOf(StaleLease)
    expect(await storage.log('news', 'a')).toEqual([])
  })

  it('keeps its tables in the schema it is given', async () => {
    const other = postgres(pg, { schema: 'tenant one' })
    await other.create('news', 'a', meta, { states: { content: bytes(1) } })
    expect(await storage.load('news', 'a')).toBeUndefined()
    expect((await other.load('news', 'a'))?.meta).toEqual({ ...meta, updatedAt: meta.createdAt })
  })
})

describe('a server on postgres', () => {
  const article: ServerType = defineType('example/article', {
    content: object({ title: text(), body: text() })
  })
  const paragraph = (id: string, words: string) =>
    ({ id, type: 'base/text', class: 'text', children: [{ text: words }] })
  const servers: QuorumServer[] = []
  const clients: Client[] = []

  afterEach(async () => {
    clients.splice(0).forEach((client) => client.close())
    for (const server of servers.splice(0)) {
      await server.close()
    }
  })

  async function start() {
    const server = createServer({
      types: [article],
      storage: postgres(pg),
      authenticate: (token) => (token === 'alice' ? { principal: alice, namespaces: ['news'] } : null),
      idle: 50
    })
    servers.push(server)
    const http = await server.listen(0)
    return { server, url: `ws://localhost:${(http.address() as AddressInfo).port}` }
  }

  it('keeps what a client wrote for a second server to read', async () => {
    const { server, url } = await start()
    await server.create('news', 'p-1', 'example/article', {
      title: [paragraph('t', 'Harbour')],
      body: [paragraph('b', 'The harbour in winter.')]
    })
    const client = createClient({ url, token: 'alice', grace: 20 })
    clients.push(client)
    const handle = await client.open('news', 'p-1')
    const editor = createTextbitEditor({ shared: handle.content.getAttr('body') as Y.Node })
    Transforms.insertText(editor, 'Cold. ', { at: { path: [0, 0], offset: 0 } })
    expect(Node.string(editor.children[0])).toBe('Cold. The harbour in winter.')
    const started = Date.now()
    while (handle.hasUnsavedChanges && Date.now() - started < 5000) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(handle.hasUnsavedChanges).toBe(false)
    client.close()
    await server.close()
    servers.splice(servers.indexOf(server), 1)

    const { server: second } = await start()
    expect((await second.read('news', 'p-1'))?.json).toMatchObject({
      body: [{ children: [{ text: 'Cold. The harbour in winter.' }] }]
    })
  })
})

describe('the schema', () => {
  const meta = { type: 'example/article', incarnation: 'i', createdAt: 0 }

  it('can be created by the host, the adapter only checking it', async () => {
    const db = new PGlite()
    for (const statement of postgresSchema({ schema: 'docs' })) {
      await db.query(statement)
    }
    const store = postgres(db, { schema: 'docs', createTables: false })
    await store.create('news', 'a-1', meta, { states: {} })
    expect((await store.load('news', 'a-1'))?.meta.type).toBe('example/article')
    const [row] = (await db.query<{ version: number }>('SELECT version FROM docs.schema_version')).rows
    expect(row.version).toBe(POSTGRES_SCHEMA_VERSION)
  })

  it('is not created when told not to, and its absence said plainly', async () => {
    const store = postgres(new PGlite(), { createTables: false })
    await expect(store.load('news', 'a-1')).rejects.toThrow(/no tables in "y_quorum"/)
  })

  it('refuses tables of another version', async () => {
    const db = new PGlite()
    await postgres(db).load('news', 'a-1')
    await db.query('UPDATE y_quorum.schema_version SET version = 99')
    await expect(postgres(db).load('news', 'a-1')).rejects.toThrow(/schema version 99/)
  })
})
