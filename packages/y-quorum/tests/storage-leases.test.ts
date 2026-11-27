// Leases in the storages without a server of their own: deleting a document
// ends its lease, so the node holding it writes nothing more
import { describe, expect, it } from 'vitest'
import { memory, StaleLease } from '../lib'
import { sqlite } from '../lib/sqlite'


describe('deleting a held document', () => {
  const meta = { type: 'example/plan', incarnation: 'i', createdAt: 0 }
  const entry = {
    seq: 1, at: 0, layer: 'content' as const, actor: { by: 'person:alice' }, update: new Uint8Array()
  }
  const node = { id: 'n1', address: 'ws://n1', instance: 'n1-1' }

  it.each([['memory', () => memory()], ['SQLite', () => sqlite(':memory:')]] as const)(
    'ends the lease with the next epoch in %s, so its holder writes nothing more',
    async (_name, make) => {
      const store = make()
      await store.create('news', 'd-1', meta, { states: {} })
      const held = await store.lease!('news', 'd-1', node, 60_000)
      expect(await store.leaseOf!('news', 'd-1')).toMatchObject({ holder: 'n1', epoch: held.epoch })
      await store.delete('news', 'd-1')
      expect((await store.lease!('news', 'd-1', node, 60_000)).epoch).toBeGreaterThan(held.epoch)
      await expect(store.append('news', 'd-1', [entry], held.epoch))
        .rejects.toBeInstanceOf(StaleLease)
      await store.close?.()
    }
  )
})

describe('a lease passed on', () => {
  const meta = { type: 'example/plan', incarnation: 'i', createdAt: 0 }

  it.each([['memory', () => memory()], ['SQLite', () => sqlite(':memory:')]] as const)(
    'fences in %s what is written beside the log: history, versions, records, checkpoints',
    async (_name, make) => {
      const store = make()
      await store.create('news', 'd-1', meta, { states: {} })
      const old = await store.lease!('news', 'd-1', { id: 'n1', address: 'ws://n1', instance: 'n1-1' }, 60_000)
      await store.releaseLease!('news', 'd-1', 'n1')
      const taken = await store.lease!('news', 'd-1', { id: 'n2', address: 'ws://n2', instance: 'n2-1' }, 60_000)
      const history = {
        doc: 'news/d-1', seq: 1, from: 0, to: 0, layer: 'content' as const, at: 0, until: 0,
        actor: { by: 'person:alice' }, kind: 'edit' as const, payloadHash: 'p', prevHash: 'g', hash: 'h'
      }
      const version = { id: 'v', seq: 0, at: 0, by: 'person:alice', kind: 'saved' as const }
      const record = { seq: 1, logSeq: 0, kind: 'note', at: 0, actor: 'person:alice', data: null }
      const writes = (epoch: number) => [
        () => store.appendHistory('news', 'd-1', [history], epoch),
        () => store.addVersion('news', 'd-1', version, new Uint8Array([1]), epoch),
        () => store.appendRecord('news', 'd-1', record, epoch),
        () => store.checkpoint('news', 'd-1', { states: {} }, 5, epoch)
      ]
      for (const write of writes(old.epoch)) {
        await expect(write()).rejects.toBeInstanceOf(StaleLease)
      }
      expect(await store.history('news', 'd-1')).toEqual([])
      expect(await store.versionState('news', 'd-1', 'v')).toBeUndefined()
      expect((await store.load('news', 'd-1'))?.checkpoint?.seq).toBe(0)
      // The node holding it now writes
      for (const write of writes(taken.epoch)) {
        await write()
      }
      expect(await store.history('news', 'd-1')).toHaveLength(1)
      expect((await store.load('news', 'd-1'))?.checkpoint?.seq).toBe(5)
      await store.close?.()
    }
  )
})

describe('a lease run out', () => {
  const meta = { type: 'example/plan', incarnation: 'i', createdAt: 0 }
  const node = { id: 'n1', address: 'ws://n1', instance: 'n1-1' }

  it.each([['memory', () => memory()], ['SQLite', () => sqlite(':memory:')]] as const)(
    'is kept, epoch and all, in %s by the node that had it when nobody took it meanwhile',
    async (_name, make) => {
      const store = make()
      await store.create('news', 'd-1', meta, { states: {} })
      const held = await store.lease!('news', 'd-1', node, 20)
      await new Promise((resolve) => setTimeout(resolve, 40))
      expect((await store.lease!('news', 'd-1', node, 60_000)).epoch).toBe(held.epoch)
      await store.close?.()
    }
  )
})

describe('a deleted document', () => {
  const meta = { type: 'example/plan', incarnation: 'i', createdAt: 0 }

  it('keeps nothing written beside it in SQLite, by a node that has not noticed', async () => {
    const store = sqlite(':memory:')
    await store.create('news', 'd-1', meta, { states: {} })
    await store.delete('news', 'd-1')
    await store.appendHistory('news', 'd-1', [
      { seq: 1, from: 1, to: 1, at: 0, kind: 'edit', actor: { by: 'person:alice' }, hash: 'h' }
    ] as never, undefined)
    await store.appendRecord('news', 'd-1', { seq: 1, logSeq: 0, kind: 'k', at: 0, actor: 'person:alice', data: {} }, undefined)
    expect(await store.claimClient('news', 'd-1', 7, 'alice')).toBe(false)
    // Nor is the id used again
    expect(await store.create('news', 'd-1', meta, { states: {} })).toBe('deleted')
    expect(await store.load('news', 'd-1')).toBeUndefined()
    expect(await store.history('news', 'd-1')).toEqual([])
    await store.close?.()
  })
})
