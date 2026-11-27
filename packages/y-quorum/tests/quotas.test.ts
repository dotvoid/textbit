// No tenant crowds out the others on a node: documents loaded per namespace,
// writes per second (slowed, never refused), document size, and loads at once
import { afterEach, describe, expect, it } from 'vitest'
import type { AddressInfo } from 'node:net'
import * as Y from '@y/y'
import { PROTOCOL_VERSION, ToClient, ToServer } from '@dotvoid/y-quorum-client/protocol'
import { defineType, object, string } from '@dotvoid/y-quorum-client/model'
import { createServer, memory, type QuorumServer, type ServerOptions, type ServerType } from '../lib'
import { RawClient } from './_raw'

const note: ServerType = defineType('example/note', { content: object({ title: string() }) })
const servers: QuorumServer[] = []
const raws: RawClient[] = []

afterEach(async () => {
  raws.splice(0).forEach((raw) => raw.close())
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

async function start(options: Partial<ServerOptions>, documents: Array<[string, string]>) {
  const server = createServer({
    types: [note],
    storage: memory(),
    authenticate: () => ({ principal: { kind: 'person', id: 'alice', name: 'Alice' }, namespaces: '*' }),
    ...options
  })
  servers.push(server)
  for (const [namespace, id] of documents) {
    await server.create(namespace, id, 'example/note', { title: '' })
  }
  const port = ((await server.listen(0)).address() as AddressInfo).port
  const raw = await RawClient.connect(port)
  raws.push(raw)
  raw.send(ToServer.HELLO, { protocol: PROTOCOL_VERSION, token: 'alice' })
  await raw.next(ToClient.WELCOME)
  return { server, raw }
}

const titleOf = (doc: Y.Doc) => doc.get('content')

describe('quotas per namespace', () => {
  it('loads no more of a namespace’s documents than its quota; other namespaces go on', async () => {
    const { raw } = await start({ quota: { documents: 2 } },
      [['big', 'a'], ['big', 'b'], ['big', 'c'], ['small', 'a']])
    expect((await raw.open(1, 'big', 'a')).frame.type).toBe(ToClient.OPENED)
    expect((await raw.open(2, 'big', 'b')).frame.type).toBe(ToClient.OPENED)
    const third = await raw.open(3, 'big', 'c')
    expect(third.frame).toMatchObject({ type: ToClient.CLOSED, header: { code: 'over-limit' } })
    expect((await raw.open(4, 'small', 'a')).frame.type).toBe(ToClient.OPENED)
  })

  it('slows a namespace writing too fast, and refuses none of its writes', async () => {
    const { raw } = await start({ quota: { writesPerSecond: 10 } }, [['busy', 'a'], ['calm', 'a']])
    const { doc } = await raw.open(1, 'busy', 'a')
    const calm = await raw.open(2, 'calm', 'a')
    const started = Date.now()
    for (let seq = 1; seq <= 25; seq++) {
      raw.change(1, doc, seq, () => titleOf(doc).setAttr('title', `Title ${seq}`))
    }
    // Another tenant's write is not held up behind them
    raw.change(2, calm.doc, 1, () => titleOf(calm.doc).setAttr('title', 'Calm'))
    await raw.next(ToClient.ACK, (header) => header.ref === 2)
    expect(Date.now() - started).toBeLessThan(500)
    for (let seq = 1; seq <= 25; seq++) {
      await raw.next(ToClient.ACK, (header) => header.ref === 1 && header.seq === seq, 5000)
    }
    expect(Date.now() - started).toBeGreaterThanOrEqual(1400)
    expect(raw.frames.filter((frame) => frame.type === ToClient.REJECTED)).toEqual([])
  })

  it('refuses a write that would make a document larger than its quota, storing nothing of it',
    async () => {
      const { raw, server } = await start({ quota: { documentBytes: 2000 } }, [['news', 'a']])
      const { doc } = await raw.open(1, 'news', 'a')
      raw.change(1, doc, 1, () => titleOf(doc).setAttr('title', 'x'.repeat(4000)))
      expect((await raw.next(ToClient.REJECTED)).header.code).toBe('over-limit')
      expect(JSON.stringify((await server.read('news', 'a'))?.json)).not.toContain('xxxx')
    })

  it('loads no more documents at once than maxLoading; the rest come back later', async () => {
    const storage = memory()
    const slow = {
      ...storage,
      load: async (namespace: string, id: string) => {
        await new Promise((resolve) => setTimeout(resolve, 300))
        return storage.load(namespace, id)
      }
    }
    const { raw } = await start({ storage: slow, maxLoading: 1 }, [['news', 'a'], ['news', 'b']])
    const first = raw.open(1, 'news', 'a')
    const second = raw.open(2, 'news', 'b')
    expect((await second).frame).toMatchObject({ type: ToClient.CLOSED, header: { code: 'unavailable' } })
    expect((await first).frame.type).toBe(ToClient.OPENED)
  })
})
