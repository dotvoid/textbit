// A node closing for a deploy: it says it is not ready, keeps its heartbeat
// while it stores its documents, several at a time, and lets each go as soon as
// it is stored
import { afterEach, describe, expect, it } from 'vitest'
import { defineType, object, string, text } from '@dotvoid/y-quorum-client/model'
import type { AddressInfo } from 'node:net'
import { PROTOCOL_VERSION, ToClient, ToServer } from '@dotvoid/y-quorum-client/protocol'
import { createServer, memory, type QuorumServer, type ServerType, type Storage } from '../lib'
import { RawClient } from './_raw'

const article: ServerType = defineType('example/article', {
  content: object({ body: text(), note: string() })
})
const servers: QuorumServer[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close().catch(() => undefined)))
})

describe('closing a node', () => {
  it('stores its documents several at a time, its heartbeat going on meanwhile', async () => {
    const storage = memory()
    let beats = 0
    let closing = false
    const slow: Storage = new Proxy(storage, {
      get: (target, key, receiver) => {
        const value: unknown = Reflect.get(target, key, receiver)
        if (key === 'checkpoint' && typeof value === 'function') {
          return async (...args: unknown[]) => {
            await new Promise((resolve) => setTimeout(resolve, 150))
            return (value as (...a: unknown[]) => unknown).apply(target, args)
          }
        }
        if (key === 'heartbeat' && typeof value === 'function') {
          return (...args: unknown[]) => {
            if (closing) {
              beats++
            }
            return (value as (...a: unknown[]) => unknown).apply(target, args)
          }
        }
        return value
      }
    })
    const server = createServer({
      types: [article],
      storage: slow,
      authenticate: () => ({ principal: { kind: 'person', id: 'alice', name: 'Alice' }, namespaces: '*' }),
      node: { id: 'a', address: 'ws://a' },
      nodeSecret: 'shared',
      leaseTtl: 300,
      // Kept loaded until the node closes, with writes to store then
      idle: 60_000,
      checkpointEvery: 1000
    })
    servers.push(server)
    const port = ((await server.listen(0)).address() as AddressInfo).port
    const raw = await RawClient.connect(port)
    raw.send(ToServer.HELLO, { protocol: PROTOCOL_VERSION, token: 'alice' })
    await raw.next(ToClient.WELCOME)
    const count = 16
    for (let i = 0; i < count; i++) {
      expect(await server.create('news', `d-${i}`, 'example/article', { note: '' })).toMatchObject({ ok: true })
      await server.transact('news', `d-${i}`, { principal: { kind: 'service', id: 'w', name: 'W' } },
        (content) => {
          content.setAttr('note', `Note ${i}`)
        })
      // Open, so it stays loaded until the node closes
      const { frame } = await raw.open(i + 1, 'news', `d-${i}`)
      expect(frame.header).not.toHaveProperty('code')
    }
    expect(server.stats().documents.loaded).toBe(count)
    closing = true
    const since = Date.now()
    const closed = server.close()
    expect(server.health().ready).toBe(false)
    await closed
    const took = Date.now() - since
    // One at a time would take 16 × 150 ms
    expect(took).toBeLessThan(count * 150 / 2)
    expect(beats).toBeGreaterThan(0)
    // Each let go once stored: another node takes it at once
    const lease = await storage.lease!('news', 'd-0', { id: 'b', address: 'ws://b', instance: 'b-1' }, 300)
    expect(lease.holder).toBe('b')
  })
})
