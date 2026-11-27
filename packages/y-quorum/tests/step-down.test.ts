// A node that cannot reach its store steps down: it lets its documents go, for
// another node to take, refuses openings and says it is not ready, until the
// store answers again. Being alive never depends on the store.
import { afterEach, describe, expect, it } from 'vitest'
import type { AddressInfo } from 'node:net'
import { PROTOCOL_VERSION, ToClient, ToServer } from '@dotvoid/y-quorum-client/protocol'
import { defineType, object, text } from '@dotvoid/y-quorum-client/model'
import { createServer, memory, type QuorumServer, type ServerType, type Storage } from '../lib'
import { RawClient } from './_raw'

const article: ServerType = defineType('example/article', { content: object({ body: text() }) })
const servers: QuorumServer[] = []
const raws: RawClient[] = []

afterEach(async () => {
  raws.splice(0).forEach((raw) => raw.close())
  for (const server of servers.splice(0)) {
    await Promise.race([server.close().catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 500))])
  }
})

/** The store, hanging while `away` is set */
function hanging(storage: Storage, away: { on: boolean }): Storage {
  return new Proxy(storage, {
    get: (target, key, receiver) => {
      const value: unknown = Reflect.get(target, key, receiver)
      return typeof value === 'function'
        ? (...args: unknown[]) => (away.on
          ? new Promise(() => undefined)
          : (value as (...a: unknown[]) => unknown).apply(target, args))
        : value
    }
  })
}

const status = async (port: number, path: string) => (await fetch(`http://localhost:${port}${path}`)).status
const until = async (check: () => boolean | Promise<boolean>, timeout = 4000) => {
  const start = Date.now()
  while (!(await check())) {
    if (Date.now() - start > timeout) {
      throw new Error('Timed out')
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

describe('a node whose store stops answering', () => {
  it('steps down, says it is not ready, refuses openings, and comes back with the store', async () => {
    const away = { on: false }
    const server = createServer({
      types: [article],
      storage: hanging(memory(), away),
      authenticate: () => ({ principal: { kind: 'person', id: 'alice', name: 'Alice' }, namespaces: '*' }),
      node: { id: 'a', address: 'ws://a' },
      nodeSecret: 'shared',
      leaseTtl: 300
    })
    servers.push(server)
    const port = ((await server.listen(0)).address() as AddressInfo).port
    await server.create('news', 'd-1', 'example/article', {})
    const raw = await RawClient.connect(port)
    raws.push(raw)
    raw.send(ToServer.HELLO, { protocol: PROTOCOL_VERSION, token: 'alice' })
    await raw.next(ToClient.WELCOME)
    raw.send(ToServer.OPEN, { ref: 1, namespace: 'news', id: 'd-1', mode: 'open' }, new Uint8Array())
    await raw.next(ToClient.OPENED)
    expect(await status(port, '/readyz')).toBe(200)
    expect(server.health()).toEqual({ live: true, ready: true })

    away.on = true
    // Its document let go: the client is sent away, to come back
    await until(() => raw.closed !== undefined)
    expect(await status(port, '/readyz')).toBe(503)
    expect(await status(port, '/livez')).toBe(200)
    expect(server.health()).toEqual({ live: true, ready: false })
    expect(server.stats().heartbeat).toMatchObject({ steppedDown: true })
    expect(server.stats().heartbeat!.age).toBeGreaterThan(300)
    const again = await RawClient.connect(port)
    raws.push(again)
    again.send(ToServer.HELLO, { protocol: PROTOCOL_VERSION, token: 'alice' })
    await again.next(ToClient.WELCOME)
    again.send(ToServer.OPEN, { ref: 1, namespace: 'news', id: 'd-1', mode: 'open' }, new Uint8Array())
    expect((await again.next(ToClient.CLOSED)).header.code).toBe('unavailable')

    away.on = false
    await until(async () => (await status(port, '/readyz')) === 200)
    again.send(ToServer.OPEN, { ref: 2, namespace: 'news', id: 'd-1', mode: 'open' }, new Uint8Array())
    await again.next(ToClient.OPENED, (header) => header.ref === 2)
  }, 15_000)

  it('a server of one node is ready until it closes', async () => {
    const server = createServer({ types: [article], storage: memory(), authenticate: () => null })
    servers.push(server)
    const port = ((await server.listen(0)).address() as AddressInfo).port
    expect(await status(port, '/readyz')).toBe(200)
    expect(await status(port, '/livez')).toBe(200)
    expect(await status(port, '/elsewhere')).toBe(404)
  })
})
