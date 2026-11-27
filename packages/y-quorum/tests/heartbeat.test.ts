// Liveness per node: a node keeps all its leases alive with one heartbeat a
// round; a lease is held while its holder's heartbeat is
import { afterEach, describe, expect, it } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { defineType, object, text } from '@dotvoid/y-quorum-client/model'
import { createServer, memory, postgres, type QuorumServer, type ServerType, type Storage } from '../lib'
import { sqlite } from '../lib/sqlite'

const meta = { type: 'example/plan', incarnation: 'i', createdAt: 0 }
const a1 = { id: 'a', address: 'ws://a', instance: 'a-1' }
const a2 = { id: 'a', address: 'ws://a', instance: 'a-2' }
const b1 = { id: 'b', address: 'ws://b', instance: 'b-1' }
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const stores: Array<[string, () => Storage]> = [
  ['memory', () => memory()],
  ['SQLite', () => sqlite(':memory:')],
  ['Postgres', () => postgres(new PGlite() as unknown as Parameters<typeof postgres>[0])]
]

async function withTwo(make: () => Storage) {
  const store = make()
  await store.create('news', 'd-1', meta, { states: {} })
  await store.create('news', 'd-2', meta, { states: {} })
  return store
}

describe.each(stores)('leases in %s', (_name, make) => {
  it('stay with their holder, epoch and all, when it asks again after a pause nobody used', async () => {
    const store = await withTwo(make)
    const first = await store.lease!('news', 'd-1', a1, 50)
    await wait(80)
    const again = await store.lease!('news', 'd-1', a1, 50)
    expect(again).toMatchObject({ holder: 'a', epoch: first.epoch })
    await store.close?.()
  }, 30_000)

  it('go at once, with a new epoch, to a node restarted under the same id', async () => {
    const store = await withTwo(make)
    const before = await store.lease!('news', 'd-1', a1, 60_000)
    const after = await store.lease!('news', 'd-1', a2, 60_000)
    expect(after).toMatchObject({ holder: 'a' })
    expect(after.epoch).toBeGreaterThan(before.epoch)
    await store.close?.()
  }, 30_000)

  it('are all kept alive by one heartbeat, which says which the node lost', async () => {
    const store = await withTwo(make)
    const one = await store.lease!('news', 'd-1', a1, 100)
    const two = await store.lease!('news', 'd-2', a1, 100)
    const held = [
      { namespace: 'news', id: 'd-1', epoch: one.epoch },
      { namespace: 'news', id: 'd-2', epoch: two.epoch }
    ]
    for (let i = 0; i < 4; i++) {
      await wait(40)
      expect(await store.heartbeat!(a1, 100, held)).toEqual([])
    }
    // Past the first lease's time, still held: the heartbeat kept it
    expect(await store.lease!('news', 'd-1', b1, 100)).toMatchObject({ holder: 'a', epoch: one.epoch })
    await store.delete('news', 'd-2')
    expect(await store.heartbeat!(a1, 100, held)).toEqual([{ namespace: 'news', id: 'd-2' }])
    await store.close?.()
  }, 30_000)

  it('pass to another node, with a new epoch, once their holder’s heartbeat stops', async () => {
    const store = await withTwo(make)
    const held = await store.lease!('news', 'd-1', a1, 60)
    await wait(100)
    const taken = await store.lease!('news', 'd-1', b1, 60)
    expect(taken).toMatchObject({ holder: 'b' })
    expect(taken.epoch).toBeGreaterThan(held.epoch)
    expect(await store.heartbeat!(a1, 60, [{ namespace: 'news', id: 'd-1', epoch: held.epoch }]))
      .toEqual([{ namespace: 'news', id: 'd-1' }])
    await store.close?.()
  }, 30_000)
})

const article: ServerType = defineType('example/article', { content: object({ body: text() }) })
const servers: QuorumServer[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

describe('a node holding many documents', () => {
  it('keeps them all with one call to the store a round, not one per document', async () => {
    const storage = memory()
    let calls = 0
    const counted = new Proxy(storage, {
      get: (target, key, receiver) => {
        const value: unknown = Reflect.get(target, key, receiver)
        if ((key === 'lease' || key === 'heartbeat') && typeof value === 'function') {
          return (...args: unknown[]) => {
            calls++
            return (value as (...a: unknown[]) => unknown).apply(target, args)
          }
        }
        return value
      }
    })
    const server = createServer({
      types: [article],
      storage: counted,
      authenticate: () => null,
      node: { id: 'a', address: 'ws://a' },
      nodeSecret: 'shared',
      leaseTtl: 300
    })
    servers.push(server)
    for (let i = 0; i < 10; i++) {
      await server.create('news', `d-${i}`, 'example/article', {})
      await server.read('news', `d-${i}`)
    }
    calls = 0
    await wait(1000)
    // A round is a third of the lease: about ten in a second, for all ten documents
    expect(calls).toBeLessThanOrEqual(12)
  })
})
