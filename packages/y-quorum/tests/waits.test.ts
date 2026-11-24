// Waiting for the server is bounded when asked: by a time, a signal, or not
// at all while the connection is down
import { afterEach, describe, expect, it } from 'vitest'
import { createServer as createHttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createClient, type Client } from '@dotvoid/y-quorum-client'
import type { Principal } from '@dotvoid/y-quorum-client/protocol'
import { defineType, object, text } from '@dotvoid/y-quorum-client/model'
import { createServer, memory, type QuorumServer, type ServerType } from '../lib'

const memo: ServerType = defineType('example/memo', { content: object({ title: text() }) })
const alice: Principal = { kind: 'person', id: 'alice', name: 'Alice' }

let server: QuorumServer | undefined
const clients: Client[] = []

// A port nothing listens on: taken, then let go
async function deadUrl() {
  const http = createHttpServer()
  await new Promise<void>((resolve) => http.listen(0, resolve))
  const { port } = http.address() as AddressInfo
  await new Promise((resolve) => http.close(resolve))
  return `ws://localhost:${port}`
}

function client(url: string) {
  const made = createClient({ url, token: 'alice', grace: 20 })
  clients.push(made)
  return made
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((made) => made.close()))
  await server?.close()
  server = undefined
})

describe('waiting', () => {
  it('gives up opening after the time given, with the server down', async () => {
    const offline = client(await deadUrl())
    await expect(offline.open('news', 'm-1', { timeout: 100 }))
      .rejects.toMatchObject({ code: 'unavailable' })
    await expect(offline.watch('news', 'm-1', ['title'], { timeout: 50 }))
      .rejects.toMatchObject({ code: 'unavailable' })
  })

  it('rejects at once while the connection is down, when asked to', async () => {
    const offline = client(await deadUrl())
    await expect.poll(() => offline.status).toBe('disconnected')
    await expect(offline.open('news', 'm-1', { offline: 'reject' }))
      .rejects.toMatchObject({ code: 'unavailable' })
  })

  it('stops waiting for a call when its signal is aborted', async () => {
    server = createServer({
      types: [memo],
      storage: memory(),
      authenticate: () => ({ principal: alice, namespaces: ['news'] }),
      rpc: { slow: () => new Promise(() => undefined) }
    })
    const url = `ws://localhost:${((await server.listen(0)).address() as AddressInfo).port}`
    const online = client(url)
    await online.ready
    const controller = new AbortController()
    const calling = online.rpc('slow', {}, { signal: controller.signal })
    controller.abort(new Error('Not any more'))
    await expect(calling).rejects.toThrow('Not any more')
  })
})
