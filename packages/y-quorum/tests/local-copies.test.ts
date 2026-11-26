// Copies kept on the device: work written offline survives the browser going
// away, and is stored once the server is back
import { afterEach, describe, expect, it } from 'vitest'
import * as Y from '@y/y'
import { IDBFactory } from 'fake-indexeddb'
import type { AddressInfo } from 'node:net'
import { createClient, indexedDb, type Client, type DocumentHandle } from '@dotvoid/y-quorum-client'
import { defineType, object, text } from '@dotvoid/y-quorum-client/model'
import type { Principal } from '@dotvoid/y-quorum-client/protocol'
import { fieldToValue } from '@dotvoid/textbit/headless'
import { createServer, memory, type QuorumServer, type ServerType, type Storage } from '../lib'

const memo: ServerType = defineType('example/memo', { content: object({ title: text() }) })
const people: Record<string, Principal> = {
  alice: { kind: 'person', id: 'alice', name: 'Alice' },
  bob: { kind: 'person', id: 'bob', name: 'Bob' }
}
const paragraph = (id: string, words: string) => ({ id, type: 'base/text', class: 'text', children: [{ text: words }] })

let storage: Storage
let server: QuorumServer | undefined
let port = 0
const clients: Client[] = []

async function start() {
  server = createServer({
    types: [memo],
    storage,
    authenticate: (token) => (people[token] ? { principal: people[token], namespaces: ['news'] } : null),
    authorize: ({ principal }) => (principal.id === 'alice' ? ['editor'] : ['reader']),
    idle: 60_000
  })
  port = ((await server.listen(port)).address() as AddressInfo).port
}

function client(local: ReturnType<typeof indexedDb>, who = 'alice') {
  const made = createClient({ url: `ws://localhost:${port}`, token: () => who, grace: 20, local, person: `person:${who}` })
  clients.push(made)
  return made
}

const type = (handle: DocumentHandle, words: string) =>
  ((handle.content.getAttr('title') as Y.Node).get(0) as Y.Node).insert(0, words)
const title = (handle: DocumentHandle) => fieldToValue(handle.content.getAttr('title') as Y.Node)
  .map((block) => block.children.map((leaf) => ('text' in leaf ? leaf.text : '')).join('')).join('\n')
const until = async (check: () => boolean | Promise<boolean>, timeout = 3000) => {
  const start = Date.now()
  while (!(await check())) {
    if (Date.now() - start > timeout) {
      throw new Error('Timed out')
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((made) => made.close().catch(() => undefined)))
  await server?.close()
  server = undefined
  port = 0
})

describe('a copy on the device', () => {
  it('keeps work written offline through a browser restart, and stores it when the server is back', async () => {
    storage = memory()
    await start()
    await server!.create('news', 'm-1', 'example/memo', { title: [paragraph('t', 'Harbour')] })
    const local = indexedDb({ indexedDB: new IDBFactory() })
    const first = client(local)
    const handle = await first.open('news', 'm-1')
    await server!.close()
    await until(() => first.status !== 'connected')
    type(handle, 'Winter ')
    await until(() => handle.saving === 'kept-here')
    // The browser goes away with the work unsent
    await first.close()

    // Opened again, offline: from the copy, at once
    const second = client(local)
    const again = await second.open('news', 'm-1')
    expect(title(again)).toBe('Winter Harbour')
    expect(again.saving).toBe('kept-here')

    // The server back: the work is stored, and the device lets go of the rows
    server = undefined
    await start()
    await until(() => again.saving === 'saved')
    expect(((await server!.read('news', 'm-1'))!.json.title as Array<{ children: Array<{ text: string }> }>)[0]
      .children[0].text).toBe('Winter Harbour')
    const person = await local.open('person:alice')
    await until(async () => (await person.read('news', 'm-1')).unsent.length === 0)
  })

  it('keeps what two tabs wrote offline, neither overwriting the other', async () => {
    storage = memory()
    await start()
    await server!.create('news', 'm-4', 'example/memo', { title: [paragraph('t', 'Harbour')] })
    const local = indexedDb({ indexedDB: new IDBFactory() })
    const [one, two] = [client(local), client(local)]
    const [first, second] = await Promise.all([one.open('news', 'm-4'), two.open('news', 'm-4')])
    await server!.close()
    await until(() => one.status !== 'connected' && two.status !== 'connected')
    type(first, 'One. ')
    type(second, 'Two. ')
    await until(() => first.saving === 'kept-here' && second.saving === 'kept-here')
    await Promise.all([one.close(), two.close()])

    // A third tab, offline: both are there
    const three = client(local)
    const third = await three.open('news', 'm-4')
    expect(title(third)).toContain('One. ')
    expect(title(third)).toContain('Two. ')
    server = undefined
    await start()
    await until(() => third.saving === 'saved')
    const stored = JSON.stringify((await server!.read('news', 'm-4'))!.json.title)
    expect(stored).toContain('One. ')
    expect(stored).toContain('Two. ')
  })

  it('lets go of the copy when the document is gone, keeping only what they wrote, readable', async () => {
    storage = memory()
    await start()
    await server!.create('news', 'm-2', 'example/memo', { title: [paragraph('t', 'Harbour')] })
    const local = indexedDb({ indexedDB: new IDBFactory() })
    const first = client(local)
    const handle = await first.open('news', 'm-2')
    type(handle, 'Kept ')
    await until(() => handle.saving === 'saved')
    await server!.close()
    await until(() => first.status !== 'connected')
    type(handle, 'Late words. ')
    await until(() => handle.saving === 'kept-here')
    // The browser goes away; the copy stays on the device
    await first.close()
    const person = await local.open('person:alice')
    expect((await person.read('news', 'm-2')).copy).toBeDefined()

    // Deleted meanwhile
    server = undefined
    await start()
    await server!.delete('news', 'm-2')
    // Opened from the copy at once; the server then says it is gone, and the copy goes
    const second = client(local)
    const again = await second.open('news', 'm-2')
    const closed: string[] = []
    again.on('closed', ({ code }) => closed.push(code))
    await until(() => closed.length === 1)
    expect(closed).toEqual(['not-found'])
    await until(async () => (await person.read('news', 'm-2')).copy === undefined)
    expect((await person.read('news', 'm-2')).unsent).toEqual([])
    // What she wrote and never got stored, and nothing else of the document
    const [work] = await second.handedBack()
    expect(work).toMatchObject({ id: 'm-2', why: 'not-found', written: [{ path: ['title'], text: 'Late words. ' }] })
    expect(JSON.stringify(work.written)).not.toContain('Harbour')
    await second.letGo(work)
    expect(await second.handedBack()).toEqual([])
  })

  it('keeps a refused write as handed back, readable, and never sends it again', async () => {
    storage = memory()
    await start()
    await server!.create('news', 'm-3', 'example/memo', { title: [paragraph('t', 'Harbour')] })
    const local = indexedDb({ indexedDB: new IDBFactory() })
    const reader = client(local, 'bob')
    const handle = await reader.open('news', 'm-3')
    const rejected: string[] = []
    handle.on('rejected', ({ code }) => rejected.push(code))
    type(handle, 'Not mine to write. ')
    await until(() => rejected.length === 1)
    await until(async () => (await reader.handedBack()).length === 1)
    const [work] = await reader.handedBack()
    expect(work).toMatchObject({ why: 'refused', written: [{ path: ['title'], text: 'Not mine to write. ' }] })
    const person = await local.open('person:bob')
    expect((await person.read('news', 'm-3')).unsent).toEqual([])
  })
})
