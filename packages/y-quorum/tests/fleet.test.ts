// Several nodes, many writers, a node that dies and a store that fails for a
// while: afterwards every acknowledged write is there, and every document's log
// and history are whole and in the stream once.
import { afterEach, describe, expect, it } from 'vitest'
import * as Y from '@y/y'
import { createClient, type Client, type DocumentHandle } from '@dotvoid/y-quorum-client'
import { defineType, object, text } from '@dotvoid/y-quorum-client/model'
import { createServer, memory, type QuorumServer, type ServerType } from '../lib'
import { Fleet, person, problemsOf } from './_fleet'

const article: ServerType = defineType('example/article', {
  content: object({ body: text() }),
  history: true
})
const paragraph = (words: string) =>
  ({ id: 'p', type: 'base/text', class: 'text', children: [{ text: words }] })

const fleets: Fleet[] = []
const clients: Client[] = []
const readers: QuorumServer[] = []

afterEach(async () => {
  clients.splice(0).forEach((client) => client.close())
  await Promise.all(fleets.splice(0).map((fleet) => fleet.close()))
  await Promise.all(readers.splice(0).map((reader) => reader.close()))
})

const until = async (check: () => boolean, timeout: number) => {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeout) {
      throw new Error('Timed out')
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

const bodyOf = (handle: DocumentHandle) => (handle.content.getAttr('body') as Y.Node).get(0) as Y.Node

describe('a fleet of nodes', () => {
  it('loses no acknowledged write and keeps every history whole through a crash and a cut store',
    async () => {
      const storage = memory()
      const fleet = new Fleet(storage, {
        types: [article],
        authenticate: (token) => ({ principal: person(token), namespaces: '*' }),
        leaseTtl: 400,
        idle: 50
      })
      fleets.push(fleet)
      const holder = await fleet.start('a')
      const others = [await fleet.start('b'), await fleet.start('c')]

      // Documents in several tenants, all held by the node that will die
      const documents = Array.from({ length: 6 }, (_, i) => ({ namespace: `team-${i % 3}`, id: `d-${i}` }))
      for (const { namespace, id } of documents) {
        await holder.server.create(namespace, id, 'example/article', { body: [paragraph('Start.')] })
      }

      // Someone on the node that will die keeps every document open there, so it holds them
      const keeper = createClient({ url: holder.url, token: 'keeper', grace: 20 })
      clients.push(keeper)
      for (const { namespace, id } of documents) {
        await keeper.open(namespace, id)
      }

      // Writers on the nodes that live, each on two documents
      const written = new Map<string, string[]>()
      const handles: Array<{ handle: DocumentHandle, key: string, writer: string }> = []
      for (let w = 0; w < 8; w++) {
        const client = createClient({ url: others[w % 2].url, token: `writer-${w}`, grace: 20 })
        clients.push(client)
        for (const { namespace, id } of [documents[w % 6], documents[(w + 3) % 6]]) {
          const handle = await client.open(namespace, id)
          handles.push({ handle, key: `${namespace}/${id}`, writer: `writer-${w}` })
        }
      }

      let typing = true
      let n = 0
      const typed = (async () => {
        while (typing) {
          const { handle, key, writer } = handles[n % handles.length]
          const word = ` ${writer}:${n++}`
          bodyOf(handle).insert(0, word)
          written.set(key, [...(written.get(key) ?? []), word.trim()])
          await new Promise((resolve) => setTimeout(resolve, 5))
        }
      })()

      await new Promise((resolve) => setTimeout(resolve, 300))
      holder.crash()
      await new Promise((resolve) => setTimeout(resolve, 600))
      await fleet.cutStore(300)
      await new Promise((resolve) => setTimeout(resolve, 400))
      typing = false
      await typed

      // Everything typed is acknowledged in the end
      keeper.close()
      await until(() => clients.every((client) => client === keeper || !client.hasUnsavedChanges), 15_000)
      // What the nodes that lived say they did
      const seen = others.map((node) => node.server.stats())
      expect(seen.reduce((sum, stats) => sum + stats.appends.count, 0)).toBeGreaterThan(0)
      expect(seen.reduce((sum, stats) => sum + stats.documents.loaded, 0)).toBe(documents.length)
      expect(seen.flatMap((stats) => stats.namespaces.map((entry) => entry.namespace)))
        .toEqual(expect.arrayContaining(['team-0', 'team-1', 'team-2']))
      clients.splice(0).forEach((client) => client.close())
      for (const node of others) {
        await node.server.close()
      }

      // A fresh server reads what was stored, as after a restart
      const reader = createServer({ types: [article], storage, authenticate: () => null })
      readers.push(reader)
      const problems: string[] = []
      for (const { namespace, id } of documents) {
        const key = `${namespace}/${id}`
        const json = JSON.stringify((await reader.read(namespace, id))?.json)
        for (const word of written.get(key) ?? []) {
          if (!json.includes(word)) {
            problems.push(`${key}: ${word} was acknowledged but is not there`)
          }
        }
        problems.push(...(await problemsOf(storage, reader, namespace, id)).map((p) => `${key}: ${p}`))
      }

      // The stream has every row once
      const ids = new Set<string>()
      const logged = new Set<string>()
      let cursor: string | undefined
      for (;;) {
        const { changes, next } = await storage.changes!(cursor, 500)
        for (const change of changes) {
          if (ids.has(change.id)) {
            problems.push(`the stream gives ${change.id} twice`)
          }
          ids.add(change.id)
          if (change.kind === 'log') {
            logged.add(`${change.namespace}/${change.document}:${change.id.split(':').at(-1)}`)
          }
        }
        if (!changes.length) {
          break
        }
        cursor = next
      }
      for (const { namespace, id } of documents) {
        for (const entry of await storage.log(namespace, id)) {
          if (!logged.has(`${namespace}/${id}:${entry.seq}`)) {
            problems.push(`${namespace}/${id}: log ${entry.seq} is not in the stream`)
          }
        }
      }
      expect(problems).toEqual([])
      expect(n).toBeGreaterThan(50)
      // The documents did change hands
      for (const { namespace, id } of documents) {
        expect((await storage.leaseOf!(namespace, id))?.epoch).toBeGreaterThan(1)
      }
    }, 30_000)
})
