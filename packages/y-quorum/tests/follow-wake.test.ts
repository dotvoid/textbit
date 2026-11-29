// Following, cheaply and once: woken by the store's writes in the same process
// or by a signal from elsewhere, the position read once, and one process
// following a consumer while the others wait to take over
import { describe, expect, it } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { follow, memory, postgres, postgresChannel, type Storage } from '../lib'
import { sqlite } from '../lib/sqlite'

const meta = { type: 'example/plan', incarnation: 'i', createdAt: 0 }
const entry = (seq: number) => ({
  seq, at: seq, layer: 'content' as const, actor: { by: 'person:alice' },
  update: new Uint8Array([seq])
})

const stores: Array<[string, () => Storage]> = [
  ['memory', () => memory()],
  ['SQLite', () => sqlite(':memory:')],
  ['Postgres', () => postgres(new PGlite() as unknown as Parameters<typeof postgres>[0])]
]

describe.each(stores)('following in %s', (_name, make) => {
  it('is woken by a write in the same process, without waiting for its next look', async () => {
    const store = make()
    await store.create('team', 'd', meta, { states: {} })
    const seen: string[] = []
    const following = follow(store, 'search', (changes) => {
      seen.push(...changes.map((change) => change.id))
    }, { idle: 60_000 })
    await expect.poll(() => seen).toEqual(['i:created'])
    const since = Date.now()
    await store.append('team', 'd', [entry(1)], undefined)
    await expect.poll(() => seen).toContain('i:log:1')
    expect(Date.now() - since).toBeLessThan(1000)
    await following.stop()
    await store.close?.()
  }, 30_000)

  it('reads its position from the store once, not on every look', async () => {
    const inner = make()
    let reads = 0
    const store: Storage = Object.assign(Object.create(null) as object, inner, {
      position: async (consumer: string) => {
        reads++
        return inner.position!(consumer)
      }
    })
    await store.create('team', 'd', meta, { states: {} })
    const seen: string[] = []
    const following = follow(store, 'search', (changes) => {
      seen.push(...changes.map((change) => change.id))
    }, { idle: 20 })
    for (let seq = 1; seq <= 5; seq++) {
      await store.append('team', 'd', [entry(seq)], undefined)
      await expect.poll(() => seen).toContain(`i:log:${seq}`)
    }
    expect(reads).toBe(1)
    await following.stop()
    await store.close?.()
  }, 30_000)

  it('is followed by one process at a time; another takes over when it stops', async () => {
    const store = make()
    await store.create('team', 'd', meta, { states: {} })
    const first: string[] = []
    const second: string[] = []
    const one = follow(store, 'hooks', (changes) => {
      first.push(...changes.map((change) => change.id))
    }, { idle: 20, hold: 300 })
    await expect.poll(() => first).toEqual(['i:created'])
    const two = follow(store, 'hooks', (changes) => {
      second.push(...changes.map((change) => change.id))
    }, { idle: 20, hold: 300 })
    await store.append('team', 'd', [entry(1)], undefined)
    await expect.poll(() => first).toContain('i:log:1')
    expect(one.holding).toBe(true)
    expect(two.holding).toBe(false)
    expect(second).toEqual([])
    await one.stop()
    await store.append('team', 'd', [entry(2)], undefined)
    // From where the first left off: nothing it delivered is delivered again
    await expect.poll(() => second, { timeout: 3000 }).toEqual(['i:log:2'])
    expect(two.holding).toBe(true)
    await two.stop()
    await store.close?.()
  }, 30_000)
})

describe('a signal from elsewhere', () => {
  it('wakes a follower given one', async () => {
    const store = memory()
    // The store as another process sees it: without this one's signal
    const elsewhere = Object.fromEntries(Object.entries(store)) as unknown as Storage
    let wakeUp: () => void = () => undefined
    const seen: string[] = []
    const following = follow(elsewhere, 'search', (changes) => {
      seen.push(...changes.map((change) => change.id))
    }, {
      idle: 60_000,
      wake: (listener) => {
        wakeUp = listener
        return () => undefined
      }
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
    await store.create('team', 'd', meta, { states: {} })
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(seen).toEqual([])
    wakeUp()
    await expect.poll(() => seen).toEqual(['i:created'])
    await following.stop()
  })

  it('comes from Postgres when the store is told to notify', async () => {
    const pg = new PGlite()
    const store = postgres(pg as unknown as Parameters<typeof postgres>[0], { notify: true })
    let notified = 0
    await pg.listen(postgresChannel(), () => {
      notified++
    })
    await store.create('team', 'd', meta, { states: {} })
    await expect.poll(() => notified).toBeGreaterThan(0)
    await store.close?.()
  }, 30_000)
})
