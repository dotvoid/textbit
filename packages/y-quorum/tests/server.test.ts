import { afterEach, describe, expect, it, vi } from 'vitest'
import * as Y from '@y/y'
import * as awarenessProtocol from '@y/protocols/awareness'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { ToClient, ToServer, type Principal } from '@dotvoid/y-quorum-client/protocol'
import {
  addItem, defineType, date, list, object, oneOf, string, text, id, toJSON, resolvePath, type ListField
} from '@dotvoid/y-quorum-client/model'
import { createClient } from '@dotvoid/y-quorum-client'
import { fieldToValue } from '@dotvoid/textbit/headless'
import {
  createServer, host, memory, type ContentView, type QuorumServer, type ServerOptions, type ServerType,
  type Storage
} from '../lib'
import { sqlite } from '../lib/sqlite'
import { RawClient } from './_raw'

const paragraph = (id: string, words: string) => ({ id, type: 'core/text', class: 'text', children: [{ text: words }] })

const plan: ServerType = {
  ...defineType('example/plan', {
    content: object({
      title: text({ plugins: 'singleLine' }),
      status: oneOf(['draft', 'published']),
      due: date({ optional: true }),
      meta: object({ slug: string() }),
      assignments: list(object({ id: id(), title: text(), status: oneOf(['todo', 'done']) }), { key: 'id' })
    }),
    records: { 'status.changed': {} }
  }),
  // Published documents are read-only for everyone; a meta-editor may change only the meta fields
  policy: ({ roles, content, paths }) => {
    seenByPolicy.push(content)
    const published = content.get('status') === 'published'
    const editor = roles.includes('editor')
    const metaEditor = roles.includes('meta-editor')
    const write = !published && (editor || (metaEditor && (paths ?? [['meta']]).every((path) => path[0] === 'meta')))
    return { read: roles.length > 0, write, records: editor ? ['status.changed'] : [] }
  }
}

// What the policy was given, to look at
const seenByPolicy: ContentView[] = []

const people: Record<string, Principal> = {
  alice: { kind: 'person', id: 'alice', name: 'Alice' },
  bob: { kind: 'person', id: 'bob', name: 'Bob' },
  carol: { kind: 'person', id: 'carol', name: 'Carol' },
  ingest: { kind: 'service', id: 'ingest', name: 'Ingest' }
}
const roles: Record<string, string[]> = { alice: ['editor'], bob: ['reader'], carol: ['meta-editor'], ingest: ['editor'] }

let server: QuorumServer
let port: number
let storage: Storage
const clients: RawClient[] = []

async function start(store: Storage = memory(), limits?: { open?: number }, more: Partial<ServerOptions> = {}) {
  storage = store
  server = createServer({
    ...more,
    types: [plan],
    storage,
    authenticate: (token) => (people[token] ? { principal: people[token], namespaces: ['news'] } : null),
    // `secret` is hidden from Bob
    authorize: ({ principal, id }) => (id === 'secret' && principal.id === 'bob' ? null : roles[principal.id] ?? null),
    rpc: { echo: (args) => args },
    ...(limits ? { limits } : {}),
    idle: 50
  })
  const http = await server.listen(0)
  port = (http.address() as AddressInfo).port
  await server.create('news', 'plan-1', 'example/plan', {
    title: [paragraph('t', 'Harbour feature')],
    status: 'draft',
    meta: { slug: 'harbour' },
    assignments: [{ id: 'text', title: [paragraph('a', 'Article')], status: 'todo' }]
  })
}

async function enter(who: string) {
  const client = await RawClient.connect(port)
  clients.push(client)
  await client.hello(who)
  return client
}

afterEach(async () => {
  clients.splice(0).forEach((client) => client.close())
  await server?.close()
})

const titleOf = (doc: Y.Doc) => resolvePath(doc.get('content'), plan.content, ['title'])!.value as Y.Node
const textOf = (field: Y.Node) => fieldToValue(field).map((block) => block.children.map((leaf) => ('text' in leaf ? leaf.text : '')).join('')).join('\n')

function typeInto(field: Y.Node, words: string) {
  const block = field.get(0) as Y.Node
  block.insert(0, words)
}

describe('the handshake', () => {
  it('refuses an unknown token and an old protocol, closing for good', async () => {
    await start()
    const stranger = await RawClient.connect(port)
    clients.push(stranger)
    stranger.send(ToServer.HELLO, { protocol: 1, token: 'mallory' })
    expect((await stranger.next(ToClient.REFUSED)).header.code).toBe('unauthenticated')
    await expect.poll(() => stranger.closed?.code).toBe(4401)

    const old = await RawClient.connect(port)
    clients.push(old)
    old.send(ToServer.HELLO, { protocol: 0, token: 'alice' })
    expect((await old.next(ToClient.REFUSED)).header.code).toBe('stale-protocol')
    await expect.poll(() => old.closed?.code).toBe(4426)
  })

  it('keeps people to their namespaces', async () => {
    await start()
    const alice = await enter('alice')
    const { frame } = await alice.open(1, 'sports', 'plan-1')
    expect(frame.type).toBe(ToClient.CLOSED)
  })
})

describe('the policy', () => {
  it('reads the content as JSON, by path, and has nothing to change it with', async () => {
    await start()
    const alice = await enter('alice')
    await alice.open(1, 'news', 'plan-1')
    const content = seenByPolicy.at(-1)!
    expect(content.get('meta.slug')).toBe('harbour')
    expect(content.get('assignments.#text.status')).toBe('todo')
    expect(content.get('title')).toMatchObject([{ children: [{ text: 'Harbour feature' }] }])
    expect(content.get('nothing.here')).toBeUndefined()
    expect(Object.keys(content)).toEqual(['get'])
  })
})

describe('writes', () => {
  it('syncs, accepts an editor’s change, acknowledges it and passes it on', async () => {
    await start()
    const alice = await enter('alice')
    const bob = await enter('bob')
    const a = await alice.open(1, 'news', 'plan-1')
    const b = await bob.open(7, 'news', 'plan-1')
    expect(toJSON(b.doc.get('content'), plan.content)).toMatchObject({ status: 'draft', meta: { slug: 'harbour' } })

    alice.change(1, a.doc, 1, () => typeInto(titleOf(a.doc), 'Winter '))
    expect((await alice.next(ToClient.ACK)).header).toMatchObject({ ref: 1, seq: 1, log: 1 })
    const passed = await bob.next(ToClient.UPDATE, (h) => h.ref === 7)
    Y.applyUpdate(b.doc, passed.payload, 'server')
    expect(textOf(titleOf(b.doc))).toBe('Winter Harbour feature')
  })

  it('tells when a document last changed, and keeps it in the store', async () => {
    await start()
    const created = (await server.read('news', 'plan-1'))!.updatedAt
    expect((await storage.load('news', 'plan-1'))?.meta.updatedAt).toBe(created)
    await new Promise((resolve) => setTimeout(resolve, 5))
    const alice = await enter('alice')
    const a = await alice.open(1, 'news', 'plan-1')
    alice.change(1, a.doc, 1, () => typeInto(titleOf(a.doc), 'Winter '))
    await alice.next(ToClient.ACK)
    const changed = (await server.read('news', 'plan-1'))!.updatedAt
    expect(changed).toBeGreaterThan(created)
    expect((await storage.load('news', 'plan-1'))?.meta.updatedAt).toBe(changed)
  })

  it('refuses a reader’s change, with the update, so the app can keep it', async () => {
    await start()
    const bob = await enter('bob')
    const b = await bob.open(1, 'news', 'plan-1')
    const sent = bob.change(1, b.doc, 1, () => typeInto(titleOf(b.doc), 'Mine '))
    const rejected = await bob.next(ToClient.REJECTED)
    expect(rejected.header.code).toBe('not-allowed')
    expect(rejected.payload).toEqual(sent)
    expect((await server.read('news', 'plan-1'))?.json).toMatchObject({ title: [{ children: [{ text: 'Harbour feature' }] }] })
  })

  it('decides per field: a meta-editor may change the slug, not the title', async () => {
    await start()
    const carol = await enter('carol')
    const c = await carol.open(1, 'news', 'plan-1')
    carol.change(1, c.doc, 1, () => (resolvePath(c.doc.get('content'), plan.content, ['meta'])!.value as Y.Node).setAttr('slug', 'winter'))
    expect((await carol.next(ToClient.ACK)).header.seq).toBe(1)
    // The title is not hers to change: her typing is stored, and undone by the server
    carol.change(1, c.doc, 2, () => typeInto(titleOf(c.doc), 'No '))
    const ack = await carol.next(ToClient.ACK, (header) => header.seq === 2)
    expect(ack.header.reverted).toMatchObject({ code: 'not-allowed', paths: [['title']] })
    expect(((await server.read('news', 'plan-1'))?.json.meta as { slug: string }).slug).toBe('winter')
    expect(JSON.stringify((await server.read('news', 'plan-1'))?.json.title)).not.toContain('No ')
    const log = await storage.log('news', 'plan-1')
    expect(log.map((entry) => entry.actor.by)).toEqual(['person:carol', 'person:carol', 'service:y-quorum'])
  })

  it('tells the client what was undone, with the change kept, and nothing to rebuild', async () => {
    await start()
    const client = createClient({ url: `ws://localhost:${port}`, token: 'carol' })
    try {
      const handle = await client.open('news', 'plan-1')
      const told: Array<{ paths: string[][], updates: Uint8Array[] }> = []
      let rejected = false
      handle.on('reverted', ({ paths, updates }) => told.push({ paths, updates }))
      handle.on('rejected', () => {
        rejected = true
      })
      const doc = handle.doc
      typeInto(titleOf(doc), 'No ')
      await handle.flush()
      expect(told).toHaveLength(1)
      expect(told[0].paths).toEqual([['title']])
      expect(told[0].updates).toHaveLength(1)
      expect(rejected).toBe(false)
      expect(handle.doc).toBe(doc)
      await expect.poll(() => textOf(titleOf(doc))).toBe('Harbour feature')
    } finally {
      await client.close()
    }
  })

  it('keeps a writer’s typing into a document made read-only meanwhile, and undoes it', async () => {
    await start()
    const alice = await enter('alice')
    const a = await alice.open(1, 'news', 'plan-1')
    alice.change(1, a.doc, 1, () => a.doc.get('content').setAttr('status', 'published'))
    await alice.next(ToClient.ACK)
    // Typed before she heard it was published
    alice.change(1, a.doc, 2, () => typeInto(titleOf(a.doc), 'Late '))
    const ack = await alice.next(ToClient.ACK, (header) => header.seq === 2)
    expect(ack.header.reverted?.paths).toEqual([['title']])
    // Undone in the document, kept in the log, and her copy follows: nothing to rebuild
    await expect.poll(async () => JSON.stringify((await server.read('news', 'plan-1'))?.json.title)).not.toContain('Late ')
    expect((await storage.log('news', 'plan-1')).map((entry) => entry.actor.by))
      .toEqual(['person:alice', 'person:alice', 'service:y-quorum'])
    // What each changed, the repair's too
    expect((await storage.log('news', 'plan-1')).map((entry) => entry.paths))
      .toEqual([[['status']], [['title']], [['title']]])
    const repair = await alice.next(ToClient.UPDATE)
    Y.applyUpdate(a.doc, repair.payload)
    expect(textOf(titleOf(a.doc))).not.toContain('Late ')
  })

  it('asks the policy again when content changes: publishing makes it read-only for everyone', async () => {
    await start()
    const alice = await enter('alice')
    const carol = await enter('carol')
    const a = await alice.open(1, 'news', 'plan-1')
    await carol.open(2, 'news', 'plan-1')
    alice.change(1, a.doc, 1, () => a.doc.get('content').setAttr('status', 'published'))
    const policy = await carol.next(ToClient.POLICY)
    expect(policy.header).toMatchObject({ ref: 2, seq: 1, capabilities: { write: false } })
    expect((await alice.next(ToClient.POLICY)).header.capabilities.write).toBe(false)
  })

  it('writes under a client id only its principal has claimed', async () => {
    await start()
    const alice = await enter('alice')
    const doc = new Y.Doc()
    await alice.open(1, 'news', 'plan-1', doc)
    // Someone else opens with the same client id
    const ingest = await enter('ingest')
    const twin = new Y.Doc()
    twin.clientID = doc.clientID
    const { frame } = await ingest.open(1, 'news', 'plan-1', twin)
    expect(frame.type).toBe(ToClient.CLOSED)
    expect((frame.header as { code: string }).code).toBe('client-id-taken')
  })

  it('holds an update that arrives before what it depends on, until that arrives', async () => {
    await start()
    const alice = await enter('alice')
    const bob = await enter('bob')
    const a = await alice.open(1, 'news', 'plan-1')
    const b = await bob.open(1, 'news', 'plan-1')
    // Two changes, sent in the wrong order
    const start1 = Y.encodeStateVector(a.doc)
    a.doc.transact(() => typeInto(titleOf(a.doc), 'One '))
    const first = Y.encodeStateAsUpdate(a.doc, start1)
    const start2 = Y.encodeStateVector(a.doc)
    a.doc.transact(() => typeInto(titleOf(a.doc), 'Two '))
    const second = Y.encodeStateAsUpdate(a.doc, start2)
    alice.send(ToServer.UPDATE, { ref: 1, layer: 'content', seq: 2 }, second)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(alice.frames.some((frame) => frame.type === ToClient.REJECTED || frame.type === ToClient.ACK)).toBe(false)
    alice.send(ToServer.UPDATE, { ref: 1, layer: 'content', seq: 1 }, first)
    const acks = [await alice.next(ToClient.ACK), await alice.next(ToClient.ACK)].map((frame) => frame.header.seq)
    expect(acks.sort()).toEqual([1, 2])
    for (const update of [await bob.next(ToClient.UPDATE), await bob.next(ToClient.UPDATE)]) {
      Y.applyUpdate(b.doc, update.payload, 'server')
    }
    expect(textOf(titleOf(b.doc))).toBe('Two One Harbour feature')
    expect((await storage.log('news', 'plan-1')).map((entry) => entry.actor.by)).toEqual(['person:alice', 'person:alice'])
  })

  it('refuses what waits too long for what it depends on, as a conflict', async () => {
    await start()
    const alice = await enter('alice')
    const a = await alice.open(1, 'news', 'plan-1')
    // A change the server never gets
    a.doc.transact(() => typeInto(titleOf(a.doc), 'Lost '))
    // 65 changes that all depend on one the server never gets
    for (let seq = 2; seq <= 66; seq++) {
      const before = Y.encodeStateVector(a.doc)
      a.doc.transact(() => typeInto(titleOf(a.doc), 'x'))
      alice.send(ToServer.UPDATE, { ref: 1, layer: 'content', seq }, Y.encodeStateAsUpdate(a.doc, before))
    }
    const rejected = await alice.next(ToClient.REJECTED)
    expect(rejected.header.code).toBe('conflict')
  })

  it('records an agent’s change as the agent’s, on behalf of the person', async () => {
    await start()
    const alice = await enter('alice')
    const a = await alice.open(1, 'news', 'plan-1')
    alice.change(1, a.doc, 1, () => typeInto(titleOf(a.doc), 'Agent '), { agent: 'copyeditor', name: 'Copy editor', run: 'r1', model: 'some-model' })
    await alice.next(ToClient.ACK)
    await server.close()
    const log = await storage.log('news', 'plan-1')
    expect(log[0].actor).toEqual({
      by: 'agent:copyeditor',
      onBehalfOf: 'person:alice',
      run: 'r1',
      model: 'some-model'
    })
  })

  it('lets code in this process write as a service, through the same rules', async () => {
    await start()
    const bob = await enter('bob')
    const b = await bob.open(1, 'news', 'plan-1')
    const accepted = await server.transact('news', 'plan-1', { principal: people.ingest }, (content) => {
      content.setAttr('due', '2026-12-24')
    })
    expect(accepted).toMatchObject({ ok: true, seq: 1, records: [] })
    const update = await bob.next(ToClient.UPDATE)
    Y.applyUpdate(b.doc, update.payload)
    expect(b.doc.get('content').getAttr('due')).toBe('2026-12-24')
    const refused = await server.transact('news', 'plan-1', { principal: people.bob }, (content) => content.setAttr('due', 'never'))
    expect(refused).toMatchObject({ ok: false, code: 'not-allowed' })
  })
})

describe('presence, records, watching and saving', () => {
  it('stamps awareness with who the server knows someone to be', async () => {
    await start()
    const alice = await enter('alice')
    const bob = await enter('bob')
    const a = await alice.open(1, 'news', 'plan-1')
    const b = await bob.open(1, 'news', 'plan-1')
    const awareness = new awarenessProtocol.Awareness(a.doc)
    awareness.setLocalState({ principal: { id: 'mallory', name: 'Not Alice' }, cursor: 1 })
    alice.send(ToServer.AWARENESS, { ref: 1 }, awarenessProtocol.encodeAwarenessUpdate(awareness, [a.doc.clientID]))
    const seen = new awarenessProtocol.Awareness(b.doc)
    awarenessProtocol.applyAwarenessUpdate(seen, (await bob.next(ToClient.AWARENESS)).payload, 'server')
    expect(seen.getStates().get(a.doc.clientID)).toMatchObject({ cursor: 1, principal: { id: 'alice', name: 'Alice' } })
  })

  it('takes from an opening only its own presence: nobody sets or clears anyone else’s', async () => {
    await start()
    const alice = await enter('alice')
    const bob = await enter('bob')
    const carol = await enter('carol')
    const a = await alice.open(1, 'news', 'plan-1')
    const b = await bob.open(1, 'news', 'plan-1')
    await carol.open(1, 'news', 'plan-1')
    const seen = new awarenessProtocol.Awareness(new Y.Doc())
    const follow = async () => awarenessProtocol.applyAwarenessUpdate(seen, (await carol.next(ToClient.AWARENESS)).payload, 'server')
    const mine = new awarenessProtocol.Awareness(a.doc)
    mine.setLocalState({ cursor: 1 })
    alice.send(ToServer.AWARENESS, { ref: 1 }, awarenessProtocol.encodeAwarenessUpdate(mine, [a.doc.clientID]))
    await follow()
    // Bob clears Alice's presence with a later clock, then shows his own
    const forged = new awarenessProtocol.Awareness(new Y.Doc())
    forged.clientID = a.doc.clientID
    forged.setLocalState({ cursor: 99 })
    forged.setLocalState(null)
    bob.send(ToServer.AWARENESS, { ref: 1 }, awarenessProtocol.encodeAwarenessUpdate(forged, [a.doc.clientID]))
    const own = new awarenessProtocol.Awareness(b.doc)
    own.setLocalState({ cursor: 2 })
    bob.send(ToServer.AWARENESS, { ref: 1 }, awarenessProtocol.encodeAwarenessUpdate(own, [b.doc.clientID]))
    await follow()
    expect(seen.getStates().get(a.doc.clientID)).toMatchObject({ cursor: 1 })
    expect(seen.getStates().get(b.doc.clientID)).toMatchObject({ cursor: 2 })
  })

  it('shows someone again as soon as they come back, though their presence clock did not move', async () => {
    await start()
    const alice = await enter('alice')
    const bob = await enter('bob')
    const a = await alice.open(1, 'news', 'plan-1')
    const b = await bob.open(1, 'news', 'plan-1')
    const awareness = new awarenessProtocol.Awareness(a.doc)
    awareness.setLocalState({ cursor: 1 })
    const update = awarenessProtocol.encodeAwarenessUpdate(awareness, [a.doc.clientID])
    alice.send(ToServer.AWARENESS, { ref: 1 }, update)
    const seen = new awarenessProtocol.Awareness(b.doc)
    awarenessProtocol.applyAwarenessUpdate(seen, (await bob.next(ToClient.AWARENESS)).payload, 'server')
    // Alice's connection drops; the server tells Bob she is gone
    alice.close()
    awarenessProtocol.applyAwarenessUpdate(seen, (await bob.next(ToClient.AWARENESS)).payload, 'server')
    expect(seen.getStates().has(a.doc.clientID)).toBe(false)
    // She comes back with the same client id and the same state, clock and all
    const again = await enter('alice')
    const fresh = new Y.Doc()
    fresh.clientID = a.doc.clientID
    await again.open(1, 'news', 'plan-1', fresh)
    again.send(ToServer.AWARENESS, { ref: 1 }, update)
    awarenessProtocol.applyAwarenessUpdate(seen, (await bob.next(ToClient.AWARENESS)).payload, 'server')
    expect(seen.getStates().get(a.doc.clientID)).toMatchObject({ cursor: 1 })
  })

  it('appends records for those allowed, to everyone who has the document open', async () => {
    await start()
    const alice = await enter('alice')
    const bob = await enter('bob')
    await alice.open(1, 'news', 'plan-1')
    await bob.open(1, 'news', 'plan-1')
    alice.send(ToServer.RECORD, { ref: 1, seq: 1, kind: 'status.changed', data: { to: 'ready' } })
    const records = await bob.next(ToClient.RECORDS)
    expect(records.header.records[0])
      .toMatchObject({ seq: 1, kind: 'status.changed', actor: 'person:alice', data: { to: 'ready' } })
    bob.send(ToServer.RECORD, { ref: 1, seq: 1, kind: 'status.changed', data: {} })
    expect((await bob.next(ToClient.REJECTED)).header.code).toBe('not-allowed')
  })

  it('pushes watched fields as they change', async () => {
    await start()
    const alice = await enter('alice')
    const watcher = await enter('bob')
    watcher.send(ToServer.OPEN, { ref: 3, namespace: 'news', id: 'plan-1', mode: 'watch', paths: ['due', 'meta.slug'] })
    expect((await watcher.next(ToClient.OPENED)).header.projection).toEqual({ due: undefined, 'meta.slug': 'harbour' })
    const a = await alice.open(1, 'news', 'plan-1')
    alice.change(1, a.doc, 1, () => a.doc.get('content').setAttr('due', '2026-12-01'))
    expect((await watcher.next(ToClient.PROJECTION)).header.projection).toEqual({ due: '2026-12-01', 'meta.slug': 'harbour' })
  })

  it('pushes watched fields while writes keep coming, not only once they stop', async () => {
    await start()
    const alice = await enter('alice')
    const watcher = await enter('bob')
    watcher.send(ToServer.OPEN, { ref: 3, namespace: 'news', id: 'plan-1', mode: 'watch', paths: ['meta.slug'] })
    await watcher.next(ToClient.OPENED)
    const a = await alice.open(1, 'news', 'plan-1')
    const meta = a.doc.get('content').getAttr('meta') as Y.Node
    // A write every 30 ms for a second, each sooner than the 100 ms the push waits
    let seq = 0
    const writing = setInterval(() => {
      seq += 1
      alice.change(1, a.doc, seq, () => meta.setAttr('slug', `harbour-${seq}`))
    }, 30)
    try {
      const pushed = await watcher.next(ToClient.PROJECTION, () => true, 1000)
      expect(pushed.header.projection).toEqual({ 'meta.slug': expect.stringMatching(/^harbour-/) })
    } finally {
      clearInterval(writing)
    }
  })

  it('watches through a list key that holds a dot, by segments', async () => {
    await start()
    await server.transact('news', 'plan-1', { principal: people.ingest }, (content) => {
      addItem(content.getAttr('assignments') as Y.Node, plan.content.fields.assignments as ListField,
        { id: 'a.jpg', title: [], status: 'done' })
    })
    const client = createClient({ url: `ws://localhost:${port}`, token: 'alice' })
    try {
      const watched = await client.watch('news', 'plan-1', [['assignments', '#a.jpg', 'status']])
      expect(watched.value).toEqual({ 'assignments.#a.jpg.status': 'done' })
    } finally {
      await client.close()
    }
  })

  it('a presence listener that throws keeps the others from nothing', async () => {
    await start()
    const client = createClient({ url: `ws://localhost:${port}`, token: 'bob' })
    // The listener's error is thrown again in a microtask, as an app's would be: caught here
    const caught: unknown[] = []
    const queue = globalThis.queueMicrotask.bind(globalThis)
    const thrown = vi.spyOn(globalThis, 'queueMicrotask').mockImplementation((task) => queue(() => {
      try {
        task()
      } catch (error) {
        caught.push(error)
      }
    }))
    try {
      const heard: number[] = []
      client.presence('news', () => {
        throw new Error('A listener of the app')
      })
      client.presence('news', (entries) => heard.push(entries.length))
      await expect.poll(() => heard.length).toBeGreaterThan(0)
      expect(caught).toEqual([expect.objectContaining({ message: 'A listener of the app' })])
    } finally {
      thrown.mockRestore()
      await client.close()
    }
  })

  it('tells followers of a namespace who has which document open, and doing what', async () => {
    await start()
    const alice = await enter('alice')
    const bob = await enter('bob')
    bob.send(ToServer.PRESENCE, { namespace: 'news', follow: true })
    expect((await bob.next(ToClient.PRESENCE)).header.entries).toEqual([])
    await alice.open(1, 'news', 'plan-1')
    const reading = await bob.next(ToClient.PRESENCE, (h) => h.entries.length > 0)
    expect(reading.header.entries[0]).toMatchObject({ principal: people.alice, id: 'plan-1', mode: 'reading' })
    alice.send(ToServer.MODE, { ref: 1, mode: 'editing', visible: false })
    const editing = await bob.next(ToClient.PRESENCE, (h) => h.entries[0]?.mode === 'editing')
    expect(editing.header.entries[0].visible).toBe(false)
  })

  it('holds at most maxDocuments loaded, letting go of unopened ones to make room', async () => {
    await start(memory(), undefined, { maxDocuments: 1, idle: 60_000 })
    await server.create('news', 'plan-2', 'example/plan', { status: 'draft', meta: { slug: 'two' } })
    const alice = await enter('alice')
    await alice.open(1, 'news', 'plan-1')
    const { frame } = await alice.open(2, 'news', 'plan-2')
    expect(frame.type).toBe(ToClient.CLOSED)
    expect(frame.header).toMatchObject({ code: 'unavailable' })
    // Nobody has plan-1 open now: it goes to make room, long before its idle time
    alice.send(ToServer.CLOSE, { ref: 1 })
    const again = await alice.open(3, 'news', 'plan-2')
    expect(again.frame.type).toBe(ToClient.OPENED)
  })

  it('names to a follower only the documents it may read', async () => {
    await start()
    await server.create('news', 'secret', 'example/plan', { status: 'draft', meta: { slug: 'secret' } })
    const alice = await enter('alice')
    const bob = await enter('bob')
    bob.send(ToServer.PRESENCE, { namespace: 'news', follow: true })
    await bob.next(ToClient.PRESENCE)
    await alice.open(1, 'news', 'secret')
    await alice.open(2, 'news', 'plan-1')
    const seen = await bob.next(ToClient.PRESENCE, (h) => h.entries.length > 0)
    expect(seen.header.entries.map((entry) => entry.id)).toEqual(['plan-1'])
  })

  it('saves once the server holds everything the client had', async () => {
    let saved: Record<string, unknown> | undefined
    await start()
    await server.close()
    server = createServer({
      types: [plan],
      storage,
      authenticate: (token) => (people[token] ? { principal: people[token], namespaces: ['news'] } : null),
      authorize: ({ principal }) => roles[principal.id] ?? null,
      onSave: ({ json, label }) => {
        saved = { ...json, label }
      }
    })
    port = ((await server.listen(0)).address() as AddressInfo).port
    const alice = await enter('alice')
    const a = await alice.open(1, 'news', 'plan-1')
    const serverVector = Buffer.from((a.frame.header as { stateVector: string }).stateVector, 'base64')
    // The save is asked for before the change arrives: it waits for it
    a.doc.transact(() => a.doc.get('content').setAttr('due', '2026-12-31'))
    alice.send(ToServer.SAVE, { ref: 1, call: 1, label: 'Before the holidays' }, Y.encodeStateVector(a.doc))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(alice.frames.some((frame) => frame.type === ToClient.SAVED)).toBe(false)
    alice.send(ToServer.UPDATE, { ref: 1, layer: 'content', seq: 1 }, Y.encodeStateAsUpdate(a.doc, serverVector))
    expect((await alice.next(ToClient.SAVED)).header.call).toBe(1)
    expect(saved).toMatchObject({ due: '2026-12-31', label: 'Before the holidays' })
  })

  it('answers calls to the host’s functions', async () => {
    await start()
    const alice = await enter('alice')
    alice.send(ToServer.RPC, { call: 5, name: 'echo', args: { hello: 'world' } })
    expect((await alice.next(ToClient.RESULT)).header).toEqual({ call: 5, ok: true, value: { hello: 'world' } })
  })

  it('keeps to its limits, with a reason of its own', async () => {
    await start(memory(), { open: 1 })
    await server.create('news', 'plan-2', 'example/plan', { status: 'draft', meta: { slug: 'two' } })
    const alice = await enter('alice')
    await alice.open(1, 'news', 'plan-1')
    const { frame } = await alice.open(2, 'news', 'plan-2')
    expect((frame.header as { code: string }).code).toBe('over-limit')
  })
})

describe('SQLite', () => {
  it('keeps documents, their log and records across a restart', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'y-quorum-'))
    try {
      await start(sqlite(join(folder, 'db.sqlite')))
      const alice = await enter('alice')
      const a = await alice.open(1, 'news', 'plan-1')
      const incarnation = (a.frame.header as { incarnation: string }).incarnation
      alice.change(1, a.doc, 1, () => typeInto(titleOf(a.doc), 'Kept '))
      await alice.next(ToClient.ACK)
      alice.send(ToServer.RECORD, { ref: 1, seq: 1, kind: 'status.changed', data: { to: 'ready' } })
      await alice.next(ToClient.RECORDS)
      alice.close()
      clients.length = 0
      await server.close()

      server = createServer({
        types: [plan],
        storage: sqlite(join(folder, 'db.sqlite')),
        authenticate: (token) => (people[token] ? { principal: people[token], namespaces: ['news'] } : null)
      })
      port = ((await server.listen(0)).address() as AddressInfo).port
      const again = await enter('alice')
      const reopened = await again.open(1, 'news', 'plan-1')
      expect((reopened.frame.header as { incarnation: string }).incarnation).toBe(incarnation)
      expect(textOf(titleOf(reopened.doc))).toBe('Kept Harbour feature')
      expect((reopened.frame.header as { records: unknown[] }).records).toHaveLength(1)
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })
})


describe('a host given JSON', () => {
  it('gets a created document’s JSON back when it unloads, and nothing is ever made from it', async () => {
    const stored: Array<Record<string, unknown>> = []
    await start(host({
      delete: async () => undefined,
      store: async (_namespace, _id, document) => {
        stored.push(document.content)
      }
    }, { cache: memory() }))
    await server.create('news', 'plan-9', 'example/plan', {
      title: [paragraph('h', 'From JSON')], status: 'draft', meta: { slug: 'json' }
    })
    const alice = await enter('alice')
    const a = await alice.open(1, 'news', 'plan-9')
    expect(textOf(titleOf(a.doc))).toBe('From JSON')
    alice.change(1, a.doc, 1, () => a.doc.get('content').setAttr('due', '2027-01-01'))
    await alice.next(ToClient.ACK)
    alice.send(ToServer.CLOSE, { ref: 1 })
    await expect.poll(() => stored.at(-1)).toMatchObject({ due: '2027-01-01', meta: { slug: 'json' } })
  })
})

describe('the log as a stream', () => {
  it('ties records to the change they came with, or the position they were made at', async () => {
    await start()
    const alice = { principal: people.alice }
    const changed = await server.transact('news', 'plan-1', alice, (content) =>
      (content.getAttr('meta') as Y.Node).setAttr('slug', 'winter'), { records: [{ kind: 'status.changed', data: {} }] })
    expect(changed).toMatchObject({ ok: true, seq: 1, records: [{ seq: 1, logSeq: 1 }] })
    const alone = await server.appendRecord('news', 'plan-1', alice, 'status.changed', {})
    expect(alone).toMatchObject({ seq: 2, logSeq: 1 })
    expect((await storage.log('news', 'plan-1')).map((entry) => entry.paths)).toEqual([[['meta', 'slug']]])
    expect((await storage.load('news', 'plan-1'))?.records.map((record) => record.logSeq)).toEqual([1, 1])
  })
})

describe('creating', () => {
  const draft = { title: [paragraph('t', 'Two')], status: 'draft', meta: { slug: 'two' } }

  it.each([['memory', () => memory()], ['SQLite', () => sqlite(':memory:')]] as const)(
    'answers what it did in %s, and a create tried again is safe with ifAbsent',
    async (_name, make) => {
      await start(make())
      const made = await server.create('news', 'plan-2', 'example/plan', draft)
      expect(made).toEqual({ ok: true, seq: 0, incarnation: expect.any(String) })
      expect(await server.create('news', 'plan-2', 'example/plan', draft))
        .toMatchObject({ ok: false, code: 'exists' })

      // Where the document has moved on, its position now
      const alice = await enter('alice')
      const a = await alice.open(1, 'news', 'plan-2')
      alice.change(1, a.doc, 1, () => typeInto(titleOf(a.doc), 'Winter'))
      await alice.next(ToClient.ACK)
      expect(await server.create('news', 'plan-2', 'example/plan', draft, { ifAbsent: true }))
        .toEqual({ ok: true, existed: true, seq: 1, incarnation: made.ok && made.incarnation })
      // One of another type is not the one asked for
      await storage.create('news', 'odd', { type: 'example/odd', incarnation: 'i', createdAt: 0 }, { states: {} })
      expect(await server.create('news', 'odd', 'example/plan', draft, { ifAbsent: true }))
        .toMatchObject({ ok: false, code: 'exists' })
    }
  )

  it('refuses what it cannot make, without throwing', async () => {
    await start()
    expect(await server.create('news', 'plan-3', 'example/plan', { status: 'gone', meta: { slug: 'x' } }))
      .toMatchObject({ ok: false, code: 'invalid', reason: expect.stringMatching(/status/) })
    expect(await server.create('news', 'plan-3', 'example/plan', { ...draft, colour: 'red' }))
      .toMatchObject({ ok: false, code: 'invalid' })
    expect(await server.create('news', 'plan-3', 'example/none', {}))
      .toMatchObject({ ok: false, code: 'invalid' })
    const system = { principal: { kind: 'service' as const, id: 'system', name: 'System' } }
    expect(await server.create('news', 'plan-3', 'example/plan', draft, { actor: system }))
      .toMatchObject({ ok: false, code: 'not-allowed' })
    expect(await storage.load('news', 'plan-3')).toBeUndefined()
  })

  it.each([['memory', () => memory()], ['SQLite', () => sqlite(':memory:')]] as const)(
    'never uses a deleted id again in %s, ifAbsent or not',
    async (_name, make) => {
      await start(make())
      await server.delete('news', 'plan-1', { principal: people.alice })
      for (const options of [{}, { ifAbsent: true }]) {
        expect(await server.create('news', 'plan-1', 'example/plan', draft, options))
          .toMatchObject({ ok: false, code: 'exists', reason: expect.stringMatching(/deleted/) })
      }
      expect(await storage.load('news', 'plan-1')).toBeUndefined()
      // A namespace deleted whole: each of its ids
      await server.create('news', 'plan-4', 'example/plan', draft)
      await server.delete('news')
      expect(await server.create('news', 'plan-4', 'example/plan', draft))
        .toMatchObject({ ok: false, code: 'exists' })
    }
  )
})

describe('deleting', () => {
  it('closes a namespace’s open documents and removes them from storage', async () => {
    await start()
    const alice = await enter('alice')
    await alice.open(1, 'news', 'plan-1')
    await server.delete('news')
    expect((await alice.next(ToClient.CLOSED)).header.code).toBe('gone')
    expect(await storage.load('news', 'plan-1')).toBeUndefined()
  })
})
