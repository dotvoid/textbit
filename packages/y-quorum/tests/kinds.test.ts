// Sets, JSON and rules on values, as the server keeps and judges them
import { afterEach, describe, expect, it } from 'vitest'
import * as Y from '@y/y'
import type { AddressInfo } from 'node:net'
import { createClient, type Client, type DocumentHandle } from '@dotvoid/y-quorum-client'
import { defineType, json, number, object, set, type StandardSchema } from '@dotvoid/y-quorum-client/model'
import type { Principal } from '@dotvoid/y-quorum-client/protocol'
import { createServer, memory, type QuorumServer, type ServerType } from '../lib'

const atMost = (most: number): StandardSchema => ({
  '~standard': {
    version: 1,
    vendor: 'test',
    validate: (value) => typeof value === 'number' && value <= most ? { value } : { issues: [{ message: `at most ${most}` }] }
  }
})
const story: ServerType = defineType('example/story', {
  content: object({
    tags: set(),
    desk: set({ values: ['news', 'sport'] }),
    shape: json({ optional: true }),
    words: number({ schema: atMost(1000) })
  })
})
const people: Record<string, Principal> = {
  alice: { kind: 'person', id: 'alice', name: 'Alice' },
  bob: { kind: 'person', id: 'bob', name: 'Bob' }
}

let server: QuorumServer
let url = ''
const clients: Client[] = []

async function start() {
  server = createServer({
    types: [story],
    storage: memory(),
    authenticate: (token) => (people[token] ? { principal: people[token], namespaces: ['news'] } : null),
    authorize: () => ['editor'],
    idle: 60_000
  })
  url = `ws://localhost:${((await server.listen(0)).address() as AddressInfo).port}`
  await server.create('news', 's-1', 'example/story', { tags: ['winter'], desk: ['news'], words: 300 })
}

async function open(token: string): Promise<DocumentHandle> {
  const client = createClient({ url, token, grace: 20 })
  clients.push(client)
  return client.open('news', 's-1')
}

const read = async () => (await server.read('news', 's-1'))!.json
const until = async (check: () => boolean | Promise<boolean>) => {
  const start = Date.now()
  while (!(await check())) {
    if (Date.now() - start > 3000) {
      throw new Error('Timed out')
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()))
  await server.close()
})

describe('a set', () => {
  it('keeps what two people add and remove at once', async () => {
    await start()
    const [alice, bob] = await Promise.all([open('alice'), open('bob')])
    ;(alice.content.getAttr('tags') as Y.Node).setAttr('harbour', true)
    ;(bob.content.getAttr('tags') as Y.Node).deleteAttr('winter')
    ;(bob.content.getAttr('tags') as Y.Node).setAttr('night', true)
    await until(async () => JSON.stringify((await read()).tags) === JSON.stringify(['harbour', 'night']))
  })

  it('refuses a string it does not allow, from anyone', async () => {
    await start()
    const alice = await open('alice')
    const refused: string[] = []
    alice.on('rejected', ({ code }) => refused.push(code))
    ;(alice.content.getAttr('desk') as Y.Node).setAttr('weather', true)
    await until(() => refused.length === 1)
    expect(refused).toEqual(['invalid'])
    expect((await read()).desk).toEqual(['news'])
  })
})

describe('rules on values', () => {
  it('undo a person’s write that breaks one, keeping it in the log', async () => {
    await start()
    const alice = await open('alice')
    const reverted: string[] = []
    alice.on('reverted', ({ reason }) => reverted.push(reason))
    alice.content.setAttr('words', 5000)
    await until(() => reverted.length === 1)
    expect(reverted[0]).toMatch(/words: at most 1000/)
    await until(async () => (await read()).words === 300)
  })

  it('refuse code’s write that breaks one, and a document made against them', async () => {
    await start()
    const result = await server.transact('news', 's-1', { principal: people.alice }, (content) => {
      content.setAttr('words', 5000)
    })
    expect(result).toMatchObject({ ok: false, code: 'invalid', reason: expect.stringMatching(/at most 1000/) })
    expect(await server.create('news', 's-2', 'example/story', { tags: [], desk: [], words: 2000 }))
      .toMatchObject({ ok: false, code: 'invalid', reason: expect.stringMatching(/at most 1000/) })
    expect(await server.create('news', 's-3', 'example/story', {
      tags: ['a'], desk: [], words: 10, shape: { type: 'Point', coordinates: [1, 2] }
    })).toMatchObject({ ok: true })
    expect((await server.read('news', 's-3'))!.json.shape).toEqual({ type: 'Point', coordinates: [1, 2] })
  })
})
