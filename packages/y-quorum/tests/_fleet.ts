// Nodes over one store, for tests where nodes die and the store fails: each
// node can crash (its sockets cut, its store hanging, nothing let go), and the
// store can be cut for everyone (every call fails) for a while.
import type { AddressInfo } from 'node:net'
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http'
import type { Duplex } from 'node:stream'
import type { Principal } from '@dotvoid/y-quorum-client/protocol'
import {
  createServer, verifyHistory, type Node, type QuorumServer, type ServerOptions, type Storage
} from '../lib'

export interface FleetNode {
  id: string
  url: string
  server: QuorumServer
  /** Dies as a process does: sockets cut, store hanging, no lease let go */
  crash(): void
}

/** The store as one node sees it: hanging once that node crashed, failing while cut */
function seenBy(storage: Storage, state: { crashed: boolean }, cut: { on: boolean }): Storage {
  return new Proxy(storage, {
    get: (target, key, receiver) => {
      const value: unknown = Reflect.get(target, key, receiver)
      if (typeof value !== 'function') {
        return value
      }
      return (...args: unknown[]) => {
        if (state.crashed) {
          return new Promise(() => undefined)
        }
        if (cut.on) {
          return Promise.reject(new Error('The store is cut off'))
        }
        return (value as (...a: unknown[]) => unknown).apply(target, args)
      }
    }
  })
}

export class Fleet {
  readonly nodes: FleetNode[] = []
  private readonly cut = { on: false }
  private readonly https: HttpServer[] = []

  constructor(
    readonly storage: Storage,
    private readonly options: Omit<ServerOptions, 'storage' | 'node' | 'nodeSecret'>
  ) {}

  async start(id: string): Promise<FleetNode> {
    const state = { crashed: false }
    const self: Node = { id, address: '' }
    const server = createServer({
      ...this.options,
      storage: seenBy(this.storage, state, this.cut),
      node: self,
      nodeSecret: 'shared between the nodes'
    })
    const http = createHttpServer()
    const sockets = new Set<Duplex>()
    http.on('upgrade', (_request, socket: Duplex) => sockets.add(socket))
    server.attach(http)
    await new Promise<void>((resolve) => http.listen(0, resolve))
    self.address = `ws://localhost:${(http.address() as AddressInfo).port}`
    this.https.push(http)
    const made: FleetNode = {
      id,
      url: self.address,
      server,
      crash: () => {
        state.crashed = true
        http.close()
        sockets.forEach((socket) => socket.destroy())
      }
    }
    this.nodes.push(made)
    return made
  }

  /** Every store call fails, on every node, for `ms` */
  async cutStore(ms: number) {
    this.cut.on = true
    await new Promise((resolve) => setTimeout(resolve, ms))
    this.cut.on = false
  }

  /** Closes the nodes still running; a crashed one never finishes */
  async close() {
    await Promise.all(this.nodes.map((node) => Promise.race([
      node.server.close().catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 1000))
    ])))
    this.https.forEach((http) => http.close())
  }
}

/** What is wrong with one document as stored: nothing, when it is whole */
export async function problemsOf(
  storage: Storage, reader: QuorumServer, namespace: string, id: string
): Promise<string[]> {
  const problems: string[] = []
  const log = await storage.log(namespace, id)
  log.forEach((entry, i) => {
    if (entry.seq !== i + 1) {
      problems.push(`log position ${i + 1} holds ${entry.seq}`)
    }
  })
  const lines: string[] = []
  for await (const line of reader.exportHistory(namespace, id)) {
    lines.push(line)
  }
  const verdict = verifyHistory(lines)
  if (!verdict.ok) {
    problems.push(`history: ${verdict.reason} at ${verdict.seq}`)
  }
  const covered = new Set<number>()
  for (const line of lines) {
    const entry = JSON.parse(line) as { from?: number, to?: number }
    for (let seq = entry.from ?? 1; seq <= (entry.to ?? 0); seq++) {
      covered.add(seq)
    }
  }
  const missing = log.filter((entry) => !covered.has(entry.seq)).map((entry) => entry.seq)
  if (missing.length) {
    problems.push(`history leaves out log positions ${missing.join(', ')}`)
  }
  return problems
}

export const person = (id: string): Principal => ({ kind: 'person', id, name: id })
