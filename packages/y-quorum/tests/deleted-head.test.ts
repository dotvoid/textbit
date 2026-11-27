// A deleted document leaves its last history head behind, so what was destroyed
// can still be proven against a head kept elsewhere
import { describe, expect, it } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { memory, postgres, type Change, type Storage } from '../lib'
import { sqlite } from '../lib/sqlite'
import type { HistoryEntry } from '../lib/history'

const meta = { type: 'example/plan', incarnation: 'i', createdAt: 0 }
const entry = (seq: number): HistoryEntry => ({
  doc: 'news/d-1', seq, from: seq, to: seq, layer: 'content', at: 0, until: 0,
  actor: { by: 'person:alice' }, kind: 'edit', payloadHash: 'p', prevHash: `h${seq - 1}`,
  hash: `h${seq}`
})

async function deletedChanges(store: Storage): Promise<Change[]> {
  const all: Change[] = []
  let cursor: string | undefined
  for (;;) {
    const { changes, next } = await store.changes!(cursor, 100)
    if (!changes.length) {
      return all.filter((change) => change.kind === 'deleted')
    }
    all.push(...changes)
    cursor = next
  }
}

const stores: Array<[string, () => Storage]> = [
  ['memory', () => memory()],
  ['SQLite', () => sqlite(':memory:')],
  ['Postgres', () => {
    const pg = new PGlite()
    return postgres(pg as unknown as Parameters<typeof postgres>[0])
  }]
]

describe('a deleted document', () => {
  it.each(stores)('keeps its last history head in %s, one document or a whole namespace',
    async (_name, make) => {
      const store = make()
      await store.create('news', 'd-1', meta, { states: {} })
      await store.create('news', 'd-2', meta, { states: {} })
      await store.appendHistory('news', 'd-1', [entry(1), entry(2)], undefined)
      await store.delete('news', 'd-1', 'person:alice')
      await store.delete('news')
      const deleted = await deletedChanges(store)
      expect(deleted.find((change) => change.document === 'd-1'))
        .toMatchObject({ head: { seq: 2, hash: 'h2' }, by: 'person:alice' })
      // Without history, nothing to keep
      expect(deleted.find((change) => change.document === 'd-2')).not.toHaveProperty('head')
      await store.close?.()
    }, 30_000)
})
