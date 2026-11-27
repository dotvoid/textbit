// Whose a client id is never changes while a document lives: a document asks
// the store once, not on every write
import { afterEach, describe, expect, it } from 'vitest'
import type { AddressInfo } from 'node:net'
import { PROTOCOL_VERSION, ToClient, ToServer } from '@dotvoid/y-quorum-client/protocol'
import { defineType, object, string } from '@dotvoid/y-quorum-client/model'
import { createServer, memory, type QuorumServer, type ServerType, type Storage } from '../lib'
import { RawClient } from './_raw'

const note: ServerType = defineType('example/note', { content: object({ title: string() }) })
const servers: QuorumServer[] = []
const raws: RawClient[] = []

afterEach(async () => {
  raws.splice(0).forEach((raw) => raw.close())
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

describe('a writer’s client id', () => {
  it('is looked up in the store once per document, not on every write', async () => {
    const storage = memory()
    let lookups = 0
    const counted: Storage = {
      ...storage,
      clientHolder: (...args) => {
        lookups++
        return storage.clientHolder!(...args)
      }
    }
    const server = createServer({
      types: [note],
      storage: counted,
      authenticate: () => ({ principal: { kind: 'person', id: 'alice', name: 'Alice' }, namespaces: '*' })
    })
    servers.push(server)
    await server.create('news', 'a', 'example/note', { title: '' })
    const port = ((await server.listen(0)).address() as AddressInfo).port
    const raw = await RawClient.connect(port)
    raws.push(raw)
    raw.send(ToServer.HELLO, { protocol: PROTOCOL_VERSION, token: 'alice' })
    await raw.next(ToClient.WELCOME)
    const { doc } = await raw.open(1, 'news', 'a')
    lookups = 0
    for (let seq = 1; seq <= 20; seq++) {
      raw.change(1, doc, seq, () => doc.get('content').setAttr('title', `Title ${seq}`))
      await raw.next(ToClient.ACK, (header) => header.seq === seq)
    }
    expect(lookups).toBeLessThanOrEqual(1)
  })
})
