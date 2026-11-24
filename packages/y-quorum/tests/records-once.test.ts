// A record sent again after its acknowledgement was lost is stored once, also
// when the server restarted meanwhile: the id it was sent with is stored with it
import { afterEach, describe, expect, it } from 'vitest'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { ToClient, ToServer, type Principal } from '@dotvoid/y-quorum-client/protocol'
import { defineType, object, text } from '@dotvoid/y-quorum-client/model'
import { createServer, memory, postgres, type QuorumServer, type ServerType, type Storage } from '../lib'
import { sqlite } from '../lib/sqlite'
import { RawClient } from './_raw'

const memo: ServerType = defineType('example/memo', {
  content: object({ title: text() }),
  records: { 'memo.checked': {} },
  history: true
})
const alice: Principal = { kind: 'person', id: 'alice', name: 'Alice' }

const servers: QuorumServer[] = []
const clients: RawClient[] = []
const folders: string[] = []

async function start(storage: Storage) {
  const server = createServer({
    types: [memo],
    storage,
    authenticate: () => ({ principal: alice, namespaces: ['news'] }),
    authorize: () => ['editor'],
    idle: 60_000
  })
  servers.push(server)
  const port = ((await server.listen(0)).address() as AddressInfo).port
  const client = await RawClient.connect(port)
  clients.push(client)
  await client.hello('alice')
  return { server, client }
}

async function send(client: RawClient) {
  await client.open(1, 'news', 'm-1')
  client.send(ToServer.RECORD, { ref: 1, seq: 1, kind: 'memo.checked', data: { ok: true }, id: 'record-1' })
  await client.next(ToClient.ACK, (header) => header.seq === 1)
}

afterEach(async () => {
  clients.splice(0).forEach((client) => client.close())
  for (const server of servers.splice(0)) {
    await server.close().catch(() => undefined)
  }
  folders.splice(0).forEach((folder) => rmSync(folder, { recursive: true, force: true }))
})

describe('a record sent again across a restart', () => {
  it.each([
    ['memory', () => {
      const kept = memory()
      return () => ({ ...kept, close: undefined })
    }],
    ['SQLite', () => {
      const folder = mkdtempSync(join(tmpdir(), 'y-quorum-records-'))
      folders.push(folder)
      return () => sqlite(join(folder, 'db.sqlite'))
    }],
    ['Postgres', () => {
      const db = new PGlite()
      return () => postgres(db)
    }]
  ] as const)('is stored once, in %s', async (_name, prepare) => {
    const make = prepare()
    const first = await start(make())
    await first.server.create('news', 'm-1', 'example/memo', {})
    await send(first.client)
    first.client.close()
    await first.server.close()

    const storage = make()
    const second = await start(storage)
    // The acknowledgement was lost: the client sends it again
    await send(second.client)
    const records = (await storage.load('news', 'm-1'))?.records ?? []
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ kind: 'memo.checked', id: 'record-1' })
  })
})
