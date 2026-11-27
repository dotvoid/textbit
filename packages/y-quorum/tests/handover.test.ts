// A document changing hands keeps its account whole: the log says under which
// lease and through which node each write came, and a node taking over seals
// the writes the old one had not as they were written.
import { afterEach, describe, expect, it } from 'vitest'
import * as Y from '@y/y'
import { createClient, type Client, type DocumentHandle } from '@dotvoid/y-quorum-client'
import { defineType, object, text } from '@dotvoid/y-quorum-client/model'
import { createServer, memory, type QuorumServer, type ServerType } from '../lib'
import { Fleet, person } from './_fleet'

const article: ServerType = defineType('example/article', {
  content: object({ body: text() }),
  history: true
})
const paragraph = (words: string) =>
  ({ id: 'p', type: 'base/text', class: 'text', children: [{ text: words }] })

const fleets: Fleet[] = []
const clients: Client[] = []
const readers: QuorumServer[] = []

afterEach(async () => {
  clients.splice(0).forEach((client) => client.close())
  await Promise.all(fleets.splice(0).map((fleet) => fleet.close()))
  await Promise.all(readers.splice(0).map((reader) => reader.close()))
})

const until = async (check: () => boolean | Promise<boolean>, timeout = 6000) => {
  const start = Date.now()
  while (!(await check())) {
    if (Date.now() - start > timeout) {
      throw new Error('Timed out')
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

const bodyOf = (handle: DocumentHandle) => (handle.content.getAttr('body') as Y.Node).get(0) as Y.Node

async function setUp() {
  const storage = memory()
  const fleet = new Fleet(storage, {
    types: [article],
    authenticate: (token) => ({ principal: person(token), namespaces: '*' }),
    leaseTtl: 300,
    idle: 50
  })
  fleets.push(fleet)
  const a = await fleet.start('a')
  const b = await fleet.start('b')
  await a.server.create('news', 'h-1', 'example/article', { body: [paragraph('Start.')] })
  return { storage, a, b }
}

async function open(url: string, token: string) {
  const client = createClient({ url, token, grace: 20 })
  clients.push(client)
  return client.open('news', 'h-1')
}

describe('a document changing hands', () => {
  it('seals the writes the old node had not, as written: by their connection, not as recovered',
    async () => {
      const { storage, a, b } = await setUp()
      const alice = await open(a.url, 'alice')
      bodyOf(alice).insert(0, 'Before the crash. ')
      await until(() => !clients[0].hasUnsavedChanges)
      // Still in the open history entry when a dies
      a.crash()
      const bob = await open(b.url, 'bob')
      bodyOf(bob).insert(0, 'After. ')
      await until(() => !clients[1].hasUnsavedChanges)
      await b.server.close()

      const reader = createServer({ types: [article], storage, authenticate: () => null })
      readers.push(reader)
      const entries: Array<{ actor: { by: string }, connection?: string, refs?: Record<string, string> }> = []
      for await (const line of reader.exportHistory('news', 'h-1')) {
        entries.push(JSON.parse(line))
      }
      const alices = entries.filter((entry) => entry.actor?.by === 'person:alice')
      expect(alices.length).toBeGreaterThan(0)
      for (const entry of alices) {
        expect(entry.refs?.recovered).toBeUndefined()
        expect(entry.connection).toBeDefined()
      }
    }, 15_000)

  it('never stores a write as earlier than the one before, though this node’s clock be behind',
    async () => {
      const storage = memory()
      const first = createServer({ types: [article], storage, authenticate: () => null })
      await first.create('news', 'h-2', 'example/article', { body: [paragraph('Start.')] })
      await first.close()
      // A node whose clock ran an hour ahead stored the last write
      const last = (await storage.log('news', 'h-2')).at(-1)?.seq ?? 0
      const nothing = Y.encodeStateAsUpdate(new Y.Doc())
      await storage.append('news', 'h-2', [{
        seq: last + 1, at: Date.now() + 3_600_000, layer: 'content', actor: { by: 'service:x' }, update: nothing
      }], undefined)
      const next = createServer({ types: [article], storage, authenticate: () => null })
      readers.push(next)
      await next.transact('news', 'h-2', { principal: person('alice') }, (content) => {
        ;((content.getAttr('body') as Y.Node).get(0) as Y.Node).insert(0, 'Now. ')
      })
      const log = await storage.log('news', 'h-2')
      expect(log.at(-1)!.at).toBeGreaterThanOrEqual(log.at(-2)!.at)
    })

  it('keeps on each log row the lease it was written under, and the node that passed it on',
    async () => {
      const { storage, a, b } = await setUp()
      // Alice has it open on a, so a holds it; Bob is on b, which passes his writes to a
      await open(a.url, 'alice')
      const bob = await open(b.url, 'bob')
      bodyOf(bob).insert(0, 'Through b. ')
      await until(() => !clients[1].hasUnsavedChanges)
      a.crash()
      bodyOf(bob).insert(0, 'Held by b now. ')
      await until(async () => (await storage.log('news', 'h-1')).length >= 2 && !clients[1].hasUnsavedChanges)

      const log = await storage.log('news', 'h-1')
      const first = log.find((entry) => entry.actor.by === 'person:bob')!
      const last = log[log.length - 1]
      expect(first.context?.via).toBe('b')
      expect(last.context?.via).toBeUndefined()
      expect(last.epoch).toBeGreaterThan(first.epoch ?? 0)
    }, 15_000)
})
