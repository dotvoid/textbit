// The log as a stream: every row a store writes for it has a position across
// documents, given in the order its transaction commits
import { afterEach, describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DocumentRecord } from '@dotvoid/y-quorum-client/protocol'
import type { LogEntry, Storage } from '../lib'
import { sqlite } from '../lib/sqlite'

const meta = { type: 'example/article', incarnation: 'i-1', createdAt: 1 }
const entry = (seq: number, paths?: LogEntry['paths']): LogEntry => ({
  seq, at: seq, layer: 'content', actor: { by: 'person:alice' }, update: new Uint8Array([seq]),
  ...(paths ? { paths } : {})
})

let folder: string | undefined
let store: Storage | undefined

afterEach(async () => {
  await store?.close?.()
  if (folder) {
    rmSync(folder, { recursive: true, force: true })
  }
})

describe('the stream in SQLite', () => {
  it('positions every row in the order written, a delete after what it deleted', async () => {
    folder = mkdtempSync(join(tmpdir(), 'y-quorum-stream-'))
    const file = join(folder, 'stream.db')
    store = sqlite(file)
    await store.create('news', 'a', meta, { states: {} })
    await store.create('news', 'b', meta, { states: {} })
    const record: DocumentRecord = { seq: 1, logSeq: 1, kind: 'k', at: 1, actor: 'person:alice', data: null }
    await store.append('news', 'a', [entry(1, [['title']])], undefined, [record])
    await store.append('news', 'a', [entry(2)], undefined)
    await store.addVersion('news', 'b', { id: 'v', seq: 0, at: 1, by: 'person:alice', kind: 'saved' },
      new Uint8Array(), undefined)
    expect((await store.log('news', 'a')).map((logged) => logged.paths)).toEqual([[['title']], undefined])
    expect((await store.load('news', 'a'))?.records).toEqual([record])

    const read = () => {
      const db = new DatabaseSync(file, { readOnly: true })
      try {
        return (db.prepare(`SELECT kind, id FROM (
          SELECT 'created' AS kind, id, position FROM documents
          UNION ALL SELECT 'log', id, position FROM log
          UNION ALL SELECT 'record', id, position FROM records
          UNION ALL SELECT 'version', id, position FROM versions
          UNION ALL SELECT 'deleted', id, position FROM deleted
        ) ORDER BY position`).all() as Array<{ kind: string, id: string }>).map((row) => [row.kind, row.id])
      } finally {
        db.close()
      }
    }
    expect(read()).toEqual([
      ['created', 'a'], ['created', 'b'], ['log', 'a'], ['record', 'a'], ['log', 'a'], ['version', 'b']
    ])
    await store.delete('news')
    expect(read()).toEqual([['deleted', 'a'], ['deleted', 'b']])
  })
})
