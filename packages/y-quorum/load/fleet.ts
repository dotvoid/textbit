// Load on a fleet of nodes: many tenants, many writers, measured. Not part of
// `npm test`; run with `npm run load`. Sizes come from the environment:
//
//   LOAD_NODES=3 LOAD_TENANTS=50 LOAD_DOCUMENTS=500 LOAD_WRITERS=200 LOAD_OPEN=3
//   LOAD_RATE=2 (writes per second per writer) LOAD_SECONDS=30 LOAD_STORE=memory|pglite
//   LOAD_CRASH=1 (crash the first node halfway)
import { it } from 'vitest'
import * as Y from '@y/y'
import { PGlite } from '@electric-sql/pglite'
import { createClient, type Client, type DocumentHandle } from '@dotvoid/y-quorum-client'
import { defineType, object, text } from '@dotvoid/y-quorum-client/model'
import { memory, postgres, type ServerType, type Storage } from '../lib'
import { Fleet, person } from '../tests/_fleet'

const size = (name: string, fallback: number) => Number(process.env[`LOAD_${name}`] ?? fallback)

const article: ServerType = defineType('example/article', {
  content: object({ body: text() }),
  history: true
})

it('carries the load', async () => {
  const nodes = size('NODES', 3)
  const tenants = size('TENANTS', 50)
  const documents = size('DOCUMENTS', 500)
  const writers = size('WRITERS', 200)
  const open = size('OPEN', 3)
  const rate = size('RATE', 2)
  const seconds = size('SECONDS', 30)
  const store = process.env.LOAD_STORE ?? 'memory'

  let storage: Storage = memory()
  // Database statements of every kind, counted where the store is asked
  let statements = 0
  // By what they do: the first words and the tables they name
  const kinds = new Map<string, number>()
  let counting = false
  if (store === 'pglite') {
    const pg = new PGlite()
    storage = postgres({
      query: (text: string, params?: unknown[]) => {
        if (counting) {
          statements++
          const tables = [...new Set(text.match(/y_quorum"?\.(\w+)/g) ?? [])].join(' ')
          const kind = `${text.trim().split(/\s+/)[0]} ${tables}`
          kinds.set(kind, (kinds.get(kind) ?? 0) + 1)
        }
        return pg.query(text, params)
      }
    } as Parameters<typeof postgres>[0])
  }

  const fleet = new Fleet(storage, {
    types: [article],
    authenticate: (token) => ({ principal: person(token), namespaces: '*' })
  })
  for (let n = 0; n < nodes; n++) {
    await fleet.start(`n${n}`)
  }
  const heapBefore = process.memoryUsage().heapUsed

  const ids = Array.from({ length: documents }, (_, i) => ({ namespace: `t-${i % tenants}`, id: `d-${i}` }))
  for (const { namespace, id } of ids) {
    await fleet.nodes[0].server.create(namespace, id, 'example/article', {
      body: [{ id: 'p', type: 'base/text', class: 'text', children: [{ text: 'Start.' }] }]
    })
  }

  const clients: Client[] = []
  const handles: DocumentHandle[] = []
  for (let w = 0; w < writers; w++) {
    // Writers stay off the first node, so that crashing it moves documents
    const client = createClient({
      url: fleet.nodes[1 + (w % Math.max(1, nodes - 1))]?.url ?? fleet.nodes[0].url,
      token: `writer-${w}`
    })
    clients.push(client)
    for (let k = 0; k < open; k++) {
      const { namespace, id } = ids[(w * open + k) % ids.length]
      handles.push(await client.open(namespace, id))
    }
  }

  const start = Date.now()
  counting = true
  let writes = 0
  const ticks = setInterval(() => {
    for (let i = 0; i < Math.round(writers * rate / 10); i++) {
      const handle = handles[Math.floor(Math.random() * handles.length)]
      ;((handle.content.getAttr('body') as Y.Node).get(0) as Y.Node).insert(0, `w${writes++} `)
    }
  }, 100)
  if (process.env.LOAD_CRASH === '1') {
    setTimeout(() => fleet.nodes[0].crash(), seconds * 500)
  }
  await new Promise((resolve) => setTimeout(resolve, seconds * 1000))
  clearInterval(ticks)
  const settle = Date.now()
  while (clients.some((client) => client.hasUnsavedChanges) && Date.now() - settle < 60_000) {
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  const elapsed = (Date.now() - start) / 1000
  const heapAfter = process.memoryUsage().heapUsed

  process.stdout.write(JSON.stringify({
    nodes, tenants, documents, writers, open, rate, seconds, store,
    writes, writesPerSecond: Math.round(writes / elapsed),
    unsaved: clients.filter((client) => client.hasUnsavedChanges).length,
    settledInMs: Date.now() - settle,
    heapPerDocumentKiB: Math.round((heapAfter - heapBefore) / documents / 1024),
    statementsPerWrite: store === 'pglite' ? Math.round(statements / Math.max(1, writes) * 10) / 10 : undefined,
    statementKinds: Object.fromEntries([...kinds].sort((a, b) => b[1] - a[1]).slice(0, 12)),
    perNode: fleet.nodes.map((node) => ({ id: node.id, ...node.server.stats() }))
  }, null, 2) + "\n")

  clients.forEach((client) => client.close())
  await fleet.close()
})
