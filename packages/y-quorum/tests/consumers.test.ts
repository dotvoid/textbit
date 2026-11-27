// Following each tenant: the stream read for one namespace, history heads in
// it, and positions kept in the store for each consumer, so one that stops
// goes on where it was
import { describe, expect, it } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { follow, memory, postgres, type Change, type Storage } from '../lib'
import { sqlite } from '../lib/sqlite'
import type { HistoryEntry } from '../lib/history'

const meta = { type: 'example/plan', incarnation: 'i', createdAt: 0 }
const entry = (seq: number) => ({
  seq, at: seq, layer: 'content' as const, actor: { by: 'person:alice' }, update: new Uint8Array([seq])
})
const head = (doc: string, seq: number): HistoryEntry => ({
  doc, seq, from: seq, to: seq, layer: 'content', at: 0, until: 0, actor: { by: 'person:alice' },
  kind: 'edit', payloadHash: 'p', prevHash: `h${seq - 1}`, hash: `h${seq}`, payload: new Uint8Array([9])
})

const stores: Array<[string, () => Storage]> = [
  ['memory', () => memory()],
  ['SQLite', () => sqlite(':memory:')],
  ['Postgres', () => postgres(new PGlite() as unknown as Parameters<typeof postgres>[0])]
]

async function all(store: Storage, namespace?: string): Promise<Change[]> {
  const read: Change[] = []
  let cursor: string | undefined
  for (;;) {
    const { changes, next } = await store.changes!(cursor, 2, namespace ? { namespace } : undefined)
    if (!changes.length) {
      return read
    }
    read.push(...changes)
    cursor = next
  }
}

async function twoTenants(store: Storage) {
  await store.create('team-1', 'd', meta, { states: {} })
  await store.create('team-2', 'd', meta, { states: {} })
  for (let seq = 1; seq <= 3; seq++) {
    await store.append('team-1', 'd', [entry(seq)], undefined)
    await store.append('team-2', 'd', [entry(seq)], undefined)
  }
  await store.appendHistory('team-1', 'd', [head('team-1/d', 1)], undefined)
}

describe.each(stores)('following tenants in %s', (_name, make) => {
  it('reads the stream for one namespace, page by page', async () => {
    const store = make()
    await twoTenants(store)
    const one = await all(store, 'team-1')
    expect(new Set(one.map((change) => change.namespace))).toEqual(new Set(['team-1']))
    expect(one.filter((change) => change.kind === 'log')).toHaveLength(3)
    expect((await all(store)).filter((change) => change.kind === 'log')).toHaveLength(6)
    await store.close?.()
  }, 30_000)

  it('gives each history entry, its hashes but not its payload', async () => {
    const store = make()
    await twoTenants(store)
    const history = (await all(store, 'team-1')).filter((change) => change.kind === 'history')
    expect(history).toHaveLength(1)
    expect(history[0]).toMatchObject({
      id: 'i:history:1', entry: { seq: 1, hash: 'h1', prevHash: 'h0', from: 1, to: 1, kind: 'edit' }
    })
    expect(history[0]).not.toHaveProperty('entry.payload')
    await store.close?.()
  }, 30_000)

  it('keeps a consumer’s position, and follow() goes on from it after a stop', async () => {
    const store = make()
    await twoTenants(store)
    expect(await store.position!('search')).toBeUndefined()
    const seen: string[] = []
    const first = follow(store, 'search', (changes) => {
      seen.push(...changes.map((change) => change.id))
    }, { namespace: 'team-1', idle: 20 })
    await expect.poll(() => seen.length).toBe((await all(store, 'team-1')).length)
    await first.stop()
    expect(await store.position!('search')).toBeDefined()
    await store.append('team-1', 'd', [entry(4)], undefined)
    const again: string[] = []
    const second = follow(store, 'search', (changes) => {
      again.push(...changes.map((change) => change.id))
    }, { namespace: 'team-1', idle: 20 })
    await expect.poll(() => again).toEqual(['i:log:4'])
    await second.stop()
    await store.close?.()
  }, 30_000)
})

describe('follow()', () => {
  it('hands the same changes again after the handler fails, and moves on only once it does not', async () => {
    const store = memory()
    await store.create('team-1', 'd', meta, { states: {} })
    let failures = 1
    const seen: string[] = []
    const errors: unknown[] = []
    const following = follow(store, 'hook', (changes) => {
      if (failures-- > 0) {
        throw new Error('The receiver is down')
      }
      seen.push(...changes.map((change) => change.id))
    }, { idle: 20, retry: 20, onError: (error) => errors.push(error) })
    await expect.poll(() => seen).toEqual(['i:created'])
    expect(errors).toHaveLength(1)
    await following.stop()
  })
})
