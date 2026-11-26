// Creating a document as the caller: from a client, or a service for a person
import { afterEach, describe, expect, it } from 'vitest'
import type { AddressInfo } from 'node:net'
import { createClient, type Client } from '@dotvoid/y-quorum-client'
import { defineType, object, oneOf, string } from '@dotvoid/y-quorum-client/model'
import type { Path } from '@dotvoid/y-quorum-client/model'
import type { Principal } from '@dotvoid/y-quorum-client/protocol'
import { createServer, memory, type QuorumServer, type ServerType, type Storage } from '../lib'

// Anyone with roles writes a draft; only an editor makes one published
const memo: ServerType = {
  ...defineType('example/memo', { content: object({ title: string(), status: oneOf(['draft', 'published']) }), history: true }),
  policy: ({ roles, next }) => ({
    read: true,
    write: roles.includes('editor') || (roles.includes('writer') && next?.get('status') !== 'published')
  })
}
// A writer may not set when it was published, and may not change the status:
// a policy reading the paths and comparing before and after
const sheet: ServerType = {
  ...defineType('example/sheet', {
    content: object({
      status: oneOf(['draft', 'published']),
      meta: object({ publishedAt: string({ optional: true }) })
    })
  }),
  policy: ({ roles, content, next, paths }) => ({
    read: true,
    write: roles.includes('editor') || (roles.includes('writer') &&
      !(paths ?? []).some((path: Path) => path.join('.') === 'meta.publishedAt') &&
      (next?.get('status') === content.get('status') || next?.get('status') === 'draft'))
  })
}
const people: Record<string, Principal> = {
  alice: { kind: 'person', id: 'alice', name: 'Alice' },
  wes: { kind: 'person', id: 'wes', name: 'Wes' },
  bob: { kind: 'person', id: 'bob', name: 'Bob' }
}
const roles: Record<string, string[]> = { alice: ['editor'], wes: ['writer'], bob: ['reader'] }
const importer: Principal = { kind: 'service', id: 'importer', name: 'Importer' }

let server: QuorumServer
let storage: Storage
let url = ''
const clients: Client[] = []

async function start() {
  storage = memory()
  server = createServer({
    types: [memo, sheet],
    storage,
    authenticate: (token) => (people[token] ? { principal: people[token], namespaces: ['news'] } : null),
    // Nobody may make documents in `locked`
    authorize: ({ principal, id }) => id.startsWith('locked') ? null : roles[principal.id] ?? null,
    idle: 60_000
  })
  url = `ws://localhost:${((await server.listen(0)).address() as AddressInfo).port}`
}

function connect(token: string) {
  const client = createClient({ url, token, grace: 20 })
  clients.push(client)
  return client
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()))
  await server.close()
})

describe('creating as the caller', () => {
  it('as the policy judges a write from nothing: nested paths, before and after', async () => {
    await start()
    const wes = connect('wes')
    const sheetOf = (id: string, initial: Record<string, unknown>) => wes.create('news', id, 'example/sheet', initial)
    expect(await sheetOf('k-1', { status: 'draft', meta: {} })).toMatchObject({ ok: true })
    expect(await sheetOf('k-2', { status: 'draft', meta: { publishedAt: '2026-11-26' } }))
      .toMatchObject({ ok: false, code: 'not-allowed' })
    expect(await wes.create('news', 'k-3', 'example/sheet', { status: 'published', meta: {} }))
      .toMatchObject({ ok: false, code: 'not-allowed' })
  })

  it('from a client: made, named as theirs, and safe to ask again', async () => {
    await start()
    const alice = connect('alice')
    const made = await alice.create('news', 'm-1', 'example/memo', { title: 'Harbour', status: 'draft' })
    expect(made).toMatchObject({ ok: true, seq: 0 })
    expect(await storage.people('news', 'm-1')).toMatchObject({ 'person:alice': { name: 'Alice' } })
    expect((await storage.load('news', 'm-1'))?.versions?.[0]).toMatchObject({ kind: 'created', by: 'person:alice' })
    expect(await alice.create('news', 'm-1', 'example/memo', { title: 'Harbour', status: 'draft' }, { ifAbsent: true }))
      .toMatchObject({ ok: true, existed: true })
  })

  it('as the policy judges writing it as it would be', async () => {
    await start()
    const wes = connect('wes')
    expect(await wes.create('news', 'm-2', 'example/memo', { title: 'Mine', status: 'draft' }))
      .toMatchObject({ ok: true })
    expect(await wes.create('news', 'm-3', 'example/memo', { title: 'Mine', status: 'published' }))
      .toMatchObject({ ok: false, code: 'not-allowed' })
    expect(await connect('bob').create('news', 'm-4', 'example/memo', { title: 'No', status: 'draft' }))
      .toMatchObject({ ok: false, code: 'not-allowed' })
    expect(await storage.load('news', 'm-3')).toBeUndefined()
  })

  it('as not found outside the caller’s namespaces, or where they have no roles', async () => {
    await start()
    const alice = connect('alice')
    expect(await alice.create('sport', 'm-5', 'example/memo', { title: 'Far', status: 'draft' }))
      .toMatchObject({ ok: false, code: 'not-found' })
    expect(await alice.create('news', 'locked-1', 'example/memo', { title: 'Shut', status: 'draft' }))
      .toMatchObject({ ok: false, code: 'not-found' })
  })

  it('by a service for a person, both named; a person may not claim to act for another', async () => {
    await start()
    const service = server.as({ principal: importer, namespaces: ['news'] })
    expect(await service.create('news', 'm-6', 'example/memo', { title: 'Imported', status: 'draft' }, {
      onBehalfOf: people.wes
    })).toMatchObject({ ok: true })
    expect(Object.keys(await storage.people('news', 'm-6')).sort()).toEqual(['person:wes', 'service:importer'])
    const person = server.as({ principal: people.alice, namespaces: ['news'] })
    expect(await person.create('news', 'm-7', 'example/memo', { title: 'X', status: 'draft' }, {
      onBehalfOf: people.wes
    })).toMatchObject({ ok: false, code: 'not-allowed' })
  })
})

describe('opening, made first when it is not there', () => {
  it('makes it and opens it in one round trip, and opens one there as it is', async () => {
    await start()
    const alice = connect('alice')
    const create = { type: 'example/memo', initial: { title: 'Fresh', status: 'draft' } }
    const handle = await alice.open('news', 'o-1', { create })
    expect(handle.content.getAttr('title')).toBe('Fresh')
    expect(await storage.people('news', 'o-1')).toMatchObject({ 'person:alice': { name: 'Alice' } })
    // There already: opened as it is, the initial values not written again
    await server.create('news', 'o-2', 'example/memo', { title: 'Kept', status: 'draft' })
    const there = await connect('alice').open('news', 'o-2', { create })
    expect(there.content.getAttr('title')).toBe('Kept')
  })

  it('closes with the refusal when it may not be made', async () => {
    await start()
    const create = { type: 'example/memo', initial: { title: 'No', status: 'draft' } }
    await expect(connect('bob').open('news', 'o-3', { create })).rejects.toMatchObject({ code: 'not-allowed' })
    await server.create('news', 'o-4', 'example/sheet', { status: 'draft', meta: {} })
    await expect(connect('alice').open('news', 'o-4', { create })).rejects.toMatchObject({ code: 'conflict' })
  })
})
