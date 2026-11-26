// What a connection may and may not do to the server: say who it is once,
// reuse a ref, leave while a document opens, and what the server keeps right
// when its store fails, a document is deleted or unloads as it is opened again
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as Y from '@y/y'
import type { AddressInfo } from 'node:net'
import { PROTOCOL_VERSION, ToClient, ToServer, type Principal } from '@dotvoid/y-quorum-client/protocol'
import { defineType, object, oneOf, text } from '@dotvoid/y-quorum-client/model'
import {
  createServer, host, memory, type QuorumServer, type ServerOptions, type ServerType,
  type Storage
} from '../lib'
import { sqlite } from '../lib/sqlite'
import { RawClient } from './_raw'
import { historyOf } from './_history'

const paragraph = (id: string, words: string) =>
  ({ id, type: 'core/text', class: 'text', children: [{ text: words }] })

// Nobody but editors reads an embargoed memo; records are for people, not agents
const memo: ServerType = {
  ...defineType('example/memo', {
    content: object({ title: text(), status: oneOf(['draft', 'embargo']) }),
    records: { 'memo.checked': {} },
    history: true
  }),
  policy: ({ roles, content, actor }) => {
    const editor = roles.includes('editor')
    return {
      read: roles.length > 0 && (editor || content.get('status') !== 'embargo'),
      write: editor,
      records: actor.principal.kind === 'person' ? ['memo.checked'] : []
    }
  }
}

const people: Record<string, Principal> = {
  alice: { kind: 'person', id: 'alice', name: 'Alice' },
  bob: { kind: 'person', id: 'bob', name: 'Bob' },
  // A service that happens to have a person's id
  feed: { kind: 'service', id: 'alice', name: 'Feed' },
  // One the server keeps for itself
  system: { kind: 'service', id: 'system', name: 'Not the server' }
}
const roles: Record<string, string[]> = { alice: ['editor'], bob: ['reader'] }
const claim = { agent: 'helper', name: 'Helper' }

let server: QuorumServer
let port: number
let storage: Storage
const clients: RawClient[] = []

async function start(extra: Partial<ServerOptions> = {}) {
  storage = extra.storage ?? memory()
  server = createServer({
    types: [memo],
    storage,
    // `alice-alone`: Alice, with no agents acting for her
    authenticate: (token) => token === 'alice-alone'
      ? { principal: people.alice, namespaces: ['news'], agents: false }
      : people[token] ? { principal: people[token], namespaces: ['news'] } : null,
    authorize: ({ principal }) => roles[principal.id] ?? null,
    idle: 20,
    ...extra
  })
  port = ((await server.listen(0)).address() as AddressInfo).port
  for (const id of ['m-1', 'm-2']) {
    await server.create('news', id, 'example/memo', {
      title: [paragraph('t', 'Harbour')],
      status: 'draft'
    })
  }
}

async function enter(who: string) {
  const client = await RawClient.connect(port)
  clients.push(client)
  await client.hello(who)
  return client
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// The storage, telling which documents were unloaded
function unloads(store: Storage = memory()) {
  const unloaded: string[] = []
  return {
    unloaded,
    storage: {
      ...store,
      unloaded: async ({ id }) => void unloaded.push(id)
    } as Storage
  }
}

afterEach(async () => {
  clients.splice(0).forEach((client) => client.close())
  await server?.close()
})

describe('a connection', () => {
  it('says who it is once: a second HELLO is refused', async () => {
    await start()
    const alice = await enter('alice')
    alice.send(ToServer.HELLO, { protocol: PROTOCOL_VERSION, token: 'bob' })
    expect((await alice.next(ToClient.REFUSED)).header.code).toBe('unauthenticated')
  })

  it('closes what a ref named before when it is used again', async () => {
    const { storage: store, unloaded } = unloads()
    await start({ storage: store })
    const alice = await enter('alice')
    await alice.open(1, 'news', 'm-1')
    await alice.open(1, 'news', 'm-2')
    await expect.poll(() => unloaded).toContain('m-1')
  })

  it('leaves nothing open when it goes while a document is opened', async () => {
    const { storage: store, unloaded } = unloads()
    await start({
      storage: store,
      authorize: async ({ principal }) => {
        await wait(100)
        return roles[principal.id] ?? null
      }
    })
    const alice = await enter('alice')
    alice.send(ToServer.OPEN, { ref: 1, namespace: 'news', id: 'm-1', mode: 'open' },
      Y.encodeStateVector(new Y.Doc()))
    alice.close()
    await expect.poll(() => unloaded, { timeout: 2000 }).toContain('m-1')
  })

  it('stops reading when the content takes reading away', async () => {
    await start()
    const alice = await enter('alice')
    const a = await alice.open(1, 'news', 'm-1')
    const bob = await enter('bob')
    await bob.open(1, 'news', 'm-1')
    alice.change(1, a.doc, 1, () => a.doc.get('content').setAttr('status', 'embargo'))
    expect((await bob.next(ToClient.CLOSED)).header.code).toBe('not-allowed')
    bob.frames.length = 0
    alice.change(1, a.doc, 2, () => (a.doc.get('content').getAttr('title') as Y.Node).delete(0))
    await alice.next(ToClient.ACK, (header) => header.seq === 2)
    await expect(bob.next(ToClient.UPDATE, () => true, 100)).rejects.toThrow()
  })

  it('lets agents act no more once a renewed token says so', async () => {
    await start()
    const alice = await enter('alice')
    const a = await alice.open(1, 'news', 'm-1')
    alice.send(ToServer.TOKEN, { token: 'alice-alone' })
    await wait(50)
    alice.change(1, a.doc, 1, () => a.doc.get('content').setAttr('status', 'embargo'), claim)
    expect((await alice.next(ToClient.REJECTED)).header.code).toBe('not-allowed')
  })
})

describe('a frame over the limit', () => {
  it('closes that socket alone: the server goes on for everyone else', async () => {
    const onError = vi.fn()
    await start({ onError, limits: { frame: 1024 } })
    const stranger = await RawClient.connect(port)
    clients.push(stranger)
    // Before HELLO, by anyone who can reach the port
    stranger.socket.send(new Uint8Array(4096))
    await expect.poll(() => stranger.closed?.code).toBe(1009)
    expect(onError).toHaveBeenCalledWith(expect.any(Error), { during: 'socket' })
    const alice = await enter('alice')
    const { frame } = await alice.open(1, 'news', 'm-1')
    expect(frame.type).toBe(ToClient.OPENED)
  })
})

describe('frames about a document being opened', () => {
  const slowly = async ({ principal }: { principal: Principal }) => {
    await wait(100)
    return roles[principal.id] ?? null
  }

  it('wait for it: a CLOSE sent meanwhile closes it', async () => {
    const { storage: store, unloaded } = unloads()
    await start({ storage: store, authorize: slowly })
    const alice = await enter('alice')
    alice.send(ToServer.OPEN, { ref: 1, namespace: 'news', id: 'm-1', mode: 'open' }, Y.encodeStateVector(new Y.Doc()))
    alice.send(ToServer.CLOSE, { ref: 1 })
    await expect.poll(() => unloaded, { timeout: 2000 }).toContain('m-1')
  })

  it('wait for it: a call sent meanwhile is answered', async () => {
    await start({ authorize: slowly })
    const alice = await enter('alice')
    alice.send(ToServer.OPEN, { ref: 1, namespace: 'news', id: 'm-1', mode: 'open' }, Y.encodeStateVector(new Y.Doc()))
    alice.send(ToServer.SAVE, { ref: 1, call: 7 }, Y.encodeStateVector(new Y.Doc()))
    const answer = await Promise.race([
      alice.next(ToClient.SAVED, (header) => header.call === 7),
      alice.next(ToClient.RESULT, (header) => header.call === 7)
    ])
    expect(answer.header.call).toBe(7)
  })

  it('a record the storage failed to keep lets the client go, to send it again', async () => {
    const store = memory()
    await start({
      storage: { ...store, appendRecord: async () => { throw new Error('The database is away') } },
      onError: () => undefined
    })
    const alice = await enter('alice')
    await alice.open(1, 'news', 'm-1')
    alice.send(ToServer.RECORD, { ref: 1, seq: 1, kind: 'memo.checked', data: {} })
    await expect.poll(() => alice.closed?.code).toBe(1012)
  })
})

describe('costs and reports', () => {
  it('refuses a reader’s update before looking anything up', async () => {
    const store = memory()
    let lookups = 0
    await start({
      storage: {
        ...store,
        clientHolder: async (...args: Parameters<NonNullable<Storage['clientHolder']>>) => {
          lookups++
          return store.clientHolder!(...args)
        }
      }
    })
    const bob = await enter('bob')
    const { doc } = await bob.open(1, 'news', 'm-1')
    const before = lookups
    bob.change(1, doc, 1, () => doc.get('content').setAttr('status', 'embargo'))
    expect((await bob.next(ToClient.REJECTED)).header.code).toBe('not-allowed')
    expect(lookups).toBe(before)
  })

  it('tells the host when a function a client called failed', async () => {
    const onError = vi.fn()
    await start({ onError, rpc: { broken: () => { throw new Error('The archive is away') } } })
    const alice = await enter('alice')
    alice.send(ToServer.RPC, { call: 1, name: 'broken', args: {} })
    expect((await alice.next(ToClient.RESULT)).header).toMatchObject({ ok: false })
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'The archive is away' }), { during: 'rpc' })
  })
})

describe('deadlines', () => {
  it('closes a socket that never says HELLO', async () => {
    await start({ helloTimeout: 100 })
    const silent = await RawClient.connect(port)
    clients.push(silent)
    await expect.poll(() => silent.closed?.code).toBe(4401)
  })

  it('gives authenticate and authorize a time to answer, then treats them as not answering', async () => {
    const hang = new Promise<never>(() => undefined)
    await start({ authTimeout: 100, authenticate: () => hang })
    const waiting = await RawClient.connect(port)
    clients.push(waiting)
    waiting.send(ToServer.HELLO, { protocol: PROTOCOL_VERSION, token: 'alice' })
    expect((await waiting.next(ToClient.REFUSED)).header.code).toBe('unavailable')
  })

  it('answers an opening whose authorize hangs', async () => {
    await start({ authTimeout: 100, authorize: () => new Promise<never>(() => undefined) })
    const alice = await enter('alice')
    const { frame } = await alice.open(1, 'news', 'm-1')
    expect(frame.header).toMatchObject({ code: 'unavailable' })
  })
})

describe('opening', () => {
  it('refuses a header it does not understand', async () => {
    await start()
    const alice = await enter('alice')
    alice.send(ToServer.OPEN, { ref: 1, namespace: 'news', id: 'm-1', mode: 'x' } as never)
    expect((await alice.next(ToClient.CLOSED)).header).toMatchObject({ ref: 1, code: 'invalid' })
  })

  it('takes ids a host can build keys from, and refuses others', async () => {
    await start()
    for (const bad of ['', 'a/b', 'a b', '../m-1', 'x'.repeat(129)]) {
      expect(await server.create('news', bad, 'example/memo', { title: [], status: 'draft' }))
        .toMatchObject({ ok: false, code: 'invalid', reason: expect.stringMatching(/namespace or id/) })
      expect(await server.create(bad, 'm-9', 'example/memo', { title: [], status: 'draft' }))
        .toMatchObject({ ok: false, code: 'invalid', reason: expect.stringMatching(/namespace or id/) })
    }
    await server.create('news', 'urn:doc:2f1c-4a_b.v2', 'example/memo', { title: [], status: 'draft' })
    const alice = await enter('alice')
    alice.send(ToServer.OPEN, { ref: 1, namespace: 'news', id: 'a/b', mode: 'open' } as never)
    expect((await alice.next(ToClient.CLOSED)).header).toMatchObject({ ref: 1, code: 'invalid' })
    const { frame } = await alice.open(2, 'news', 'urn:doc:2f1c-4a_b.v2')
    expect(frame.type).toBe(ToClient.OPENED)
  })

  it('counts openings under way: a burst gets no further than the limit', async () => {
    await start({ limits: { open: 1 } })
    const alice = await enter('alice')
    for (const ref of [1, 2, 3]) {
      alice.send(ToServer.OPEN, { ref, namespace: 'news', id: ref === 1 ? 'm-1' : 'm-2', mode: 'open' })
    }
    const answers = await Promise.all([1, 2, 3].map((ref) => Promise.race([
      alice.next(ToClient.OPENED, (header) => header.ref === ref),
      alice.next(ToClient.CLOSED, (header) => header.ref === ref)
    ])))
    expect(answers.filter((answer) => answer.type === ToClient.OPENED)).toHaveLength(1)
  })

  it('counts documents being loaded against maxDocuments', async () => {
    await start({ maxDocuments: 1, idle: 60_000 })
    const alice = await enter('alice')
    alice.send(ToServer.OPEN, { ref: 1, namespace: 'news', id: 'm-1', mode: 'open' })
    alice.send(ToServer.OPEN, { ref: 2, namespace: 'news', id: 'm-2', mode: 'open' })
    const answers = await Promise.all([1, 2].map((ref) => Promise.race([
      alice.next(ToClient.OPENED, (header) => header.ref === ref),
      alice.next(ToClient.CLOSED, (header) => header.ref === ref)
    ])))
    expect(answers.map((answer) => answer.type).sort()).toEqual([ToClient.OPENED, ToClient.CLOSED].sort())
  })

  it('answers an open that fails on the server, rather than leave the client waiting', async () => {
    let failing = true
    await start({
      authorize: () => {
        if (failing) {
          throw new Error('The directory is away')
        }
        return ['editor']
      }
    })
    const alice = await enter('alice')
    const { frame } = await alice.open(1, 'news', 'm-1')
    expect(frame.type).toBe(ToClient.CLOSED)
    expect(frame.header).toMatchObject({ code: 'unavailable' })
    failing = false
    expect((await alice.open(2, 'news', 'm-1')).frame.type).toBe(ToClient.OPENED)
  })
})

describe('client ids', () => {
  it('are held by kind and id: a service never writes under a person’s with the same id', async () => {
    await start()
    const alice = await enter('alice')
    const { doc } = await alice.open(1, 'news', 'm-1')
    alice.change(1, doc, 1, () => doc.get('content').setAttr('status', 'draft'))
    await alice.next(ToClient.ACK)
    const feed = await enter('feed')
    const copy = new Y.Doc()
    copy.clientID = doc.clientID
    const { frame } = await feed.open(1, 'news', 'm-1', copy)
    expect(frame.type).toBe(ToClient.CLOSED)
    expect(frame.header).toMatchObject({ code: 'client-id-taken' })
  })
})

describe('the server’s own names', () => {
  it('are nobody else’s: a token for one is refused, and code may not act as one', async () => {
    const onError = vi.fn()
    await start({ onError })
    const impostor = await RawClient.connect(port)
    clients.push(impostor)
    impostor.send(ToServer.HELLO, { protocol: PROTOCOL_VERSION, token: 'system' })
    expect((await impostor.next(ToClient.REFUSED)).header.code).toBe('unauthenticated')
    expect(onError).toHaveBeenCalledWith(expect.any(Error), { during: 'authenticate' })
    const result = await server.transact('news', 'm-1', { principal: people.system },
      (content) => content.setAttr('status', 'embargo'))
    expect(result).toMatchObject({ ok: false, code: 'not-allowed' })
  })
})

describe('opening with a copy', () => {
  it('is refused when the copy does not say which incarnation it is of', async () => {
    await start()
    const alice = await enter('alice')
    const copy = new Y.Doc()
    copy.get('content').setAttr('status', 'from another time')
    alice.send(ToServer.OPEN, { ref: 1, namespace: 'news', id: 'm-1', mode: 'open', clientId: copy.clientID },
      Y.encodeStateVector(copy))
    const closed = await alice.next(ToClient.CLOSED)
    expect(closed.header).toMatchObject({ ref: 1, code: 'invalid' })
  })
})

describe('held updates', () => {
  it('are a writer’s only: a reader’s early update is refused, never held', async () => {
    await start()
    const bob = await enter('bob')
    const { doc } = await bob.open(1, 'news', 'm-1')
    // A change never sent, then one that depends on it
    doc.get('content').setAttr('status', 'draft-2')
    bob.change(1, doc, 1, () => doc.get('content').setAttr('status', 'draft-3'))
    expect((await bob.next(ToClient.REJECTED)).header.code).toBe('not-allowed')
  })
})

describe('records', () => {
  it('stores a record sent again once', async () => {
    await start()
    const alice = await enter('alice')
    await alice.open(1, 'news', 'm-1')
    for (const seq of [1, 2]) {
      alice.send(ToServer.RECORD, { ref: 1, seq, kind: 'memo.checked', data: {}, id: 'r-1' })
      await alice.next(ToClient.ACK, (header) => header.seq === seq)
    }
    expect((await storage.load('news', 'm-1'))?.records).toHaveLength(1)
  })

  it('are an agent’s by what the policy lets the agent do', async () => {
    await start()
    const alice = await enter('alice')
    await alice.open(1, 'news', 'm-1')
    alice.send(ToServer.RECORD, { ref: 1, seq: 1, kind: 'memo.checked', data: {}, claim })
    expect((await alice.next(ToClient.REJECTED)).header.code).toBe('not-allowed')
  })
})

describe('the server', () => {
  it('lets go of a client whose write it failed to store, and judges it again when sent again', async () => {
    const store = memory()
    let failing = true
    await start({
      storage: {
        ...store,
        append: (...args: Parameters<Storage['append']>) => {
          if (failing) {
            failing = false
            return Promise.reject(new Error('The store is away'))
          }
          return store.append(...args)
        }
      }
    })
    const alice = await enter('alice')
    const a = await alice.open(1, 'news', 'm-1')
    const update = alice.change(1, a.doc, 1, () => a.doc.get('content').setAttr('status', 'embargo'))
    // Neither acknowledged nor refused: the connection is closed, to come back
    await expect.poll(() => alice.closed?.code).toBe(1012)
    const again = await enter('alice')
    await again.open(1, 'news', 'm-1')
    again.send(ToServer.UPDATE, { ref: 1, layer: 'content', seq: 1 }, update)
    await again.next(ToClient.ACK, (header) => header.seq === 1)
    expect(await storage.log('news', 'm-1')).toHaveLength(1)
    expect((await server.read('news', 'm-1'))?.json.status).toBe('embargo')
  })

  it('acknowledges a write before the checkpoint it brings on is written', async () => {
    const store = memory()
    let release = () => {}
    const slow = new Promise<void>((resolve) => {
      release = resolve
    })
    await start({
      checkpointEvery: 1,
      storage: {
        ...store,
        checkpoint: async (...args: Parameters<Storage['checkpoint']>) => {
          await slow
          return store.checkpoint(...args)
        }
      }
    })
    const alice = await enter('alice')
    const a = await alice.open(1, 'news', 'm-1')
    alice.change(1, a.doc, 1, () => a.doc.get('content').setAttr('status', 'embargo'))
    // Stored, and told so, while the checkpoint still waits
    await alice.next(ToClient.ACK, (header) => header.seq === 1)
    release()
    await expect.poll(async () => (await storage.load('news', 'm-1'))?.checkpoint?.seq).toBe(1)
  })

  it('reads a document again from the log after a write stored whose answer was lost', async () => {
    const store = sqlite(':memory:')
    let lose = true
    await start({
      storage: {
        ...store,
        append: async (...args: Parameters<Storage['append']>) => {
          await store.append(...args)
          if (lose) {
            lose = false
            throw new Error('The answer was lost')
          }
        }
      }
    })
    const alice = await enter('alice')
    const a = await alice.open(1, 'news', 'm-1')
    alice.change(1, a.doc, 1, () => a.doc.get('content').setAttr('status', 'embargo'))
    await expect.poll(() => alice.closed?.code).toBe(1012)
    // What the log has, the document has: the next write follows it
    const again = await enter('alice')
    const b = await again.open(1, 'news', 'm-1')
    expect(b.doc.get('content').getAttr('status')).toBe('embargo')
    again.change(1, b.doc, 1, () => b.doc.get('content').setAttr('status', 'draft'))
    await again.next(ToClient.ACK, (header) => header.seq === 1)
    expect((await storage.log('news', 'm-1')).map((entry) => entry.seq)).toEqual([1, 2])
    expect((await server.read('news', 'm-1'))?.json.status).toBe('draft')
  })

  it('lets go of a client too far behind in reading, with 1013 to come back', async () => {
    await start()
    const alice = await enter('alice')
    await alice.open(1, 'news', 'm-1')
    // She stops reading; the server goes on sending
    alice.socket.pause()
    const large = 'x'.repeat(1024 * 1024)
    for (let i = 0; i < 80 && alice.socket.readyState === alice.socket.OPEN; i++) {
      server.send('news', 'm-1', large)
      await wait(5)
    }
    alice.socket.resume()
    await expect.poll(() => alice.closed?.code, { timeout: 10_000 }).toBe(1013)
  })

  it('writes nothing more of a deleted document', async () => {
    const stored: string[] = []
    const kept = host({
      delete: async () => undefined,
      store: async (_namespace, id) => void stored.push(id)
    }, { cache: memory() })
    await start({ storage: kept, settleAfter: 30 })
    const alice = await enter('alice')
    const a = await alice.open(1, 'news', 'm-1')
    alice.change(1, a.doc, 1, () => a.doc.get('content').setAttr('status', 'embargo'))
    await alice.next(ToClient.ACK)
    await server.delete('news', 'm-1')
    stored.length = 0
    await wait(120)
    expect(stored).toEqual([])
  })

  it('loads a document opened again as it unloads once it is stored', async () => {
    const store = memory()
    await start({
      storage: {
        ...store,
        appendHistory: async (...args: Parameters<Storage['appendHistory']>) => {
          await wait(150)
          return store.appendHistory(...args)
        }
      }
    })
    const alice = await enter('alice')
    const a = await alice.open(1, 'news', 'm-1')
    alice.change(1, a.doc, 1, () => a.doc.get('content').setAttr('status', 'embargo'))
    await alice.next(ToClient.ACK)
    alice.close()
    // Idle, and unloading: opened again meanwhile
    await wait(60)
    const again = await enter('alice')
    const b = await again.open(1, 'news', 'm-1')
    again.change(1, b.doc, 1, () => b.doc.get('content').setAttr('status', 'draft'))
    await again.next(ToClient.ACK)
    await historyOf(server, 'news', 'm-1')
    const seqs = (await storage.history('news', 'm-1')).map((entry) => entry.seq)
    expect(new Set(seqs).size).toBe(seqs.length)
  })
})
