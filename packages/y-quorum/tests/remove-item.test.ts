// Removing a list item, whatever it holds: the nodes inside it go with it,
// and are no change of their own to place in the type
import { afterEach, describe, expect, it } from 'vitest'
import * as Y from '@y/y'
import type { AddressInfo } from 'node:net'
import type { Descendant } from 'slate'
import { ToClient, type Principal } from '@dotvoid/y-quorum-client/protocol'
import {
  defineType, json, list, number, object, oneOf, set, string, text
} from '@dotvoid/y-quorum-client/model'
import { createServer, memory, type QuorumServer, type ServerType } from '../lib'
import { RawClient } from './_raw'

const p = (id: string, words: string): Descendant =>
  ({ id, class: 'text', type: 'base/text', children: [{ text: words }] }) as Descendant

const things: ServerType = defineType('example/things', {
  content: object({
    plain: list(object({ id: string(), name: string() }), { key: 'id' }),
    text: list(object({ id: string(), body: text() }), { key: 'id' }),
    emptyText: list(object({ id: string(), body: text() }), { key: 'id' }),
    object: list(object({ id: string(), meta: object({ n: number() }) }), { key: 'id' }),
    set: list(object({ id: string(), tags: set() }), { key: 'id' }),
    nested: list(object({
      id: string(),
      steps: list(object({ id: string(), body: text() }), { key: 'id' })
    }), { key: 'id' }),
    json: list(object({ id: string(), data: json() }), { key: 'id' }),
    oneOf: list(object({ id: string(), status: oneOf(['draft', 'ready']) }), { key: 'id' })
  })
})

const two = <T>(of: (id: string) => T) => [{ id: 'a', ...of('a') }, { id: 'b', ...of('b') }]
const initial = {
  plain: two((id) => ({ name: id })),
  text: two((id) => ({ body: [p(`${id}1`, `About ${id}`)] })),
  emptyText: two(() => ({ body: [] })),
  object: two((id) => ({ meta: { n: id.charCodeAt(0) } })),
  set: two((id) => ({ tags: [id, 'shared'] })),
  nested: two((id) => ({ steps: [{ id: `${id}-1`, body: [p(`${id}s`, 'Step')] }] })),
  json: two((id) => ({ data: { deep: { id } } })),
  oneOf: two(() => ({ status: 'ready' }))
}
const lists = Object.keys(initial)

const people: Record<string, Principal> = { alice: { kind: 'person', id: 'alice', name: 'Alice' } }
const service = { principal: { kind: 'service' as const, id: 'importer', name: 'Importer' } }

let server: QuorumServer
let port: number
const clients: RawClient[] = []

async function start() {
  server = createServer({
    types: [things],
    storage: memory(),
    authenticate: (token) =>
      (people[token] ? { principal: people[token], namespaces: ['news'] } : null)
  })
  port = ((await server.listen(0)).address() as AddressInfo).port
  await server.create('news', 't-1', 'example/things', initial)
}

afterEach(async () => {
  clients.splice(0).forEach((client) => client.close())
  await server?.close()
})

const idsIn = async (name: string) => {
  const json = (await server.read('news', 't-1'))?.json as Record<string, Array<{ id: string }>>
  return json[name].map((item) => item.id)
}

describe.each(lists)('removing an item from the %s list', (name) => {
  it('is taken from code', async () => {
    await start()
    expect(await server.transact('news', 't-1', service, (content) =>
      (content.getAttr(name) as Y.Node).delete(0, 1))).toMatchObject({ ok: true })
    expect(await idsIn(name)).toEqual(['b'])
  })

  it('is taken from a person', async () => {
    await start()
    const client = await RawClient.connect(port)
    clients.push(client)
    await client.hello('alice')
    const { doc } = await client.open(1, 'news', 't-1')
    client.change(1, doc, 1, () => (doc.get('content').getAttr(name) as Y.Node).delete(0, 1))
    await client.next(ToClient.ACK)
    expect(await idsIn(name)).toEqual(['b'])
  })
})

describe('what is still refused', () => {
  it('a field of an item the type does not have, in the same write as a removal', async () => {
    await start()
    expect(await server.transact('news', 't-1', service, (content) => {
      const list = content.getAttr('text') as Y.Node
      list.delete(0, 1)
      const left = list.get(0) as Y.Node
      left.setAttr('colour', 'red')
    })).toMatchObject({ ok: false, code: 'invalid', reason: expect.stringMatching(/colour/) })
    expect(await idsIn('text')).toEqual(['a', 'b'])
  })
})
