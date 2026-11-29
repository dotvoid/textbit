import type { DocumentRecord, Person, VersionInfo } from '@dotvoid/y-quorum-client/protocol'
import {
  StaleLease, changeId, type ChangeOf, type Checkpoint, type CreatedAs, type Lease, type LiveNode, type LogEntry, type Storage,
  type StoredMeta
} from '../types'
import type { HistoryEntry } from '../history'
import { signalling } from './signal'

interface Kept {
  meta: StoredMeta
  checkpoint: Checkpoint & { seq: number }
  entries: LogEntry[]
  records: DocumentRecord[]
  versions: Array<{ version: VersionInfo, state: Uint8Array }>
  history: HistoryEntry[]
  claims: Map<number, string>
  people: Record<string, Person>
}

/** Storage in memory: for tests and trying things out. Gone when the process ends. */
export function memory(): Storage {
  return signalling(memoryStore())
}

function memoryStore(): Storage {
  const documents = new Map<string, Kept>()
  // Ids once deleted, with when and by whom: never used again
  const deleted = new Map<string, { at: number, by?: string, incarnation: string }>()
  // Leases outlive what they lease. A lease is held while its holder, as the
  // instance that took it, is alive in `nodes`
  const leases = new Map<string, { holder: string, instance: string, address: string, epoch: number }>()
  const nodes = new Map<string, { instance: string, until: number }>()
  const aliveUntil = (holder: string, instance: string) => {
    const alive = nodes.get(holder)
    return holder && alive?.instance === instance && alive.until > Date.now() ? alive.until : 0
  }
  const shown = (key: string): Lease | undefined => {
    const lease = leases.get(key)
    return lease && {
      holder: lease.holder, address: lease.address, epoch: lease.epoch,
      until: aliveUntil(lease.holder, lease.instance)
    }
  }
  const beat = (node: LiveNode, ttl: number) =>
    nodes.set(node.id, { instance: node.instance, until: Date.now() + ttl })
  // The stream, in the order it was written; a deleted document's rows go with it
  let stream: ChangeOf[] = []
  // Where each consumer of the stream is, and which process holds it until when
  const consumers = new Map<string, { position?: string, holder?: string, until: number }>()
  const consumer = (name: string) => {
    let kept = consumers.get(name)
    if (!kept) {
      kept = { until: 0 }
      consumers.set(name, kept)
    }
    return kept
  }
  let streamed = 0
  const positions = new WeakMap<ChangeOf, number>()
  const add = (change: ChangeOf) => {
    positions.set(change, ++streamed)
    stream.push(change)
  }
  const at = (namespace: string, id: string) =>
    ({ namespace, document: id, incarnation: get(namespace, id).meta.incarnation })
  const keyOf = (namespace: string, id: string) => `${namespace}\u0000${id}`
  // Fenced: a node whose lease passed to another writes nothing
  const fence = (namespace: string, id: string, epoch: number | undefined) => {
    if (epoch !== undefined && leases.get(keyOf(namespace, id))?.epoch !== epoch) {
      throw new StaleLease(namespace, id)
    }
  }
  const get = (namespace: string, id: string) => {
    const kept = documents.get(keyOf(namespace, id))
    if (!kept) {
      throw new Error(`y-quorum: no document ${namespace}/${id}`)
    }
    return kept
  }

  return {
    load: async (namespace, id) => {
      const kept = documents.get(keyOf(namespace, id))
      return kept && {
        meta: kept.meta,
        checkpoint: kept.checkpoint,
        entries: kept.entries.filter((entry) => entry.seq > kept.checkpoint.seq),
        records: [...kept.records],
        versions: kept.versions.map(({ version }) => version),
        ...(kept.history.length ? { historyHead: { seq: kept.history.at(-1)!.seq, hash: kept.history.at(-1)!.hash, to: kept.history.at(-1)!.to } } : {})
      }
    },
    create: async (namespace, id, meta, checkpoint): Promise<CreatedAs> => {
      const key = keyOf(namespace, id)
      if (documents.has(key)) {
        return 'exists'
      }
      if (deleted.has(key)) {
        return 'deleted'
      }
      documents.set(key, {
        meta: { ...meta, updatedAt: meta.createdAt }, checkpoint: { ...checkpoint, seq: 0 },
        entries: [], records: [], versions: [], history: [], claims: new Map(), people: {}
      })
      add({ ...at(namespace, id), kind: 'created', type: meta.type, at: meta.createdAt })
      return 'created'
    },
    append: async (namespace, id, entries, epoch, records = []) => {
      fence(namespace, id, epoch)
      const kept = get(namespace, id)
      kept.entries.push(...entries)
      for (const entry of entries) {
        kept.meta = { ...kept.meta, updatedAt: Math.max(kept.meta.updatedAt ?? 0, entry.at) }
      }
      get(namespace, id).records.push(...records)
      for (const entry of entries) {
        add({ ...at(namespace, id), kind: 'log', entry: withoutUpdate(entry) })
      }
      for (const record of records) {
        add({ ...at(namespace, id), kind: 'record', record })
      }
    },
    fencing: true,
    lease: async (namespace, id, node, ttl) => {
      const key = keyOf(namespace, id)
      const current = leases.get(key)
      const mine = current?.holder === node.id && current.instance === node.instance
      // A node restarted under the same id takes its own at once
      const restarted = current?.holder === node.id && !mine
      if (!current || (!mine && (restarted || !aliveUntil(current.holder, current.instance)))) {
        leases.set(key, {
          holder: node.id, instance: node.instance, address: node.address,
          epoch: (current?.epoch ?? 0) + 1
        })
      } else if (mine) {
        current.address = node.address
      }
      beat(node, ttl)
      return shown(key)!
    },
    heartbeat: async (node, ttl, held) => {
      beat(node, ttl)
      return held.filter(({ namespace, id, epoch }) => {
        const lease = leases.get(keyOf(namespace, id))
        return !lease || lease.holder !== node.id || lease.instance !== node.instance ||
          lease.epoch !== epoch
      }).map(({ namespace, id }) => ({ namespace, id }))
    },
    leaseOf: async (namespace, id) => shown(keyOf(namespace, id)),
    holdersIn: async (namespace) => {
      const found = new Map<string, string>()
      for (const [key, lease] of leases) {
        if (key.startsWith(`${namespace}\u0000`) && aliveUntil(lease.holder, lease.instance)) {
          found.set(lease.holder, lease.address)
        }
      }
      return [...found].map(([holder, address]) => ({ holder, address }))
    },
    releaseLease: async (namespace, id, node) => {
      const current = leases.get(keyOf(namespace, id))
      if (current?.holder === node) {
        current.holder = ''
        current.instance = ''
      }
    },
    prune: async (namespace, id, { before, upTo }) => {
      const kept = get(namespace, id)
      const gone = kept.entries.filter((entry) => entry.at < before && entry.seq <= upTo)
      kept.entries = kept.entries.filter((entry) => !gone.includes(entry))
      if (gone.length) {
        stream = stream.filter((change) => !(change.kind === 'log' && change.namespace === namespace &&
          change.document === id && gone.some((entry) => entry.seq === change.entry.seq)))
        add({ ...at(namespace, id), kind: 'pruned', upTo: gone.at(-1)!.seq, at: Date.now() })
      }
      for (const entry of kept.history) {
        // A signature is what proves the rest: it is never let go
        if (entry.until < before && entry.kind !== 'signature') {
          delete entry.payload
        }
      }
    },
    addPeople: async (namespace, id, people) => {
      Object.assign(get(namespace, id).people, people)
    },
    people: async (namespace, id) => ({ ...documents.get(keyOf(namespace, id))?.people }),
    erasePerson: async (key) => {
      for (const document of documents.values()) {
        delete document.people[key]
      }
    },
    clientHolder: async (namespace, id, client) => documents.get(keyOf(namespace, id))?.claims.get(client),
    checkpoint: async (namespace, id, checkpoint, seq, epoch) => {
      fence(namespace, id, epoch)
      get(namespace, id).checkpoint = { ...checkpoint, seq }
    },
    appendRecord: async (namespace, id, record, epoch) => {
      fence(namespace, id, epoch)
      get(namespace, id).records.push(record)
      add({ ...at(namespace, id), kind: 'record', record })
    },
    log: async (namespace, id, from = 0) => get(namespace, id).entries.filter((entry) => entry.seq > from),
    appendHistory: async (namespace, id, entries, epoch) => {
      fence(namespace, id, epoch)
      get(namespace, id).history.push(...entries)
      for (const entry of entries) {
        const shown: Omit<HistoryEntry, 'payload'> & { payload?: Uint8Array } = { ...entry }
        delete shown.payload
        add({ ...at(namespace, id), kind: 'history', entry: shown })
      }
    },
    position: async (name) => consumers.get(name)?.position,
    keepPosition: async (name, position, holder) => {
      const kept = consumer(name)
      if (holder !== undefined && (kept.holder !== holder || kept.until <= Date.now())) {
        return false
      }
      kept.position = position
      return true
    },
    holdConsumer: async (name, holder, ttl) => {
      const kept = consumer(name)
      const now = Date.now()
      if (kept.holder === holder || !kept.holder || kept.until <= now) {
        kept.holder = holder
        kept.until = now + ttl
        return true
      }
      return false
    },
    releaseConsumer: async (name, holder) => {
      const kept = consumers.get(name)
      if (kept?.holder === holder) {
        kept.holder = undefined
        kept.until = 0
      }
    },
    history: async (namespace, id, from = 0, limit) => get(namespace, id).history
      .filter((entry) => entry.seq > from).slice(0, limit),
    addVersion: async (namespace, id, version, state, epoch) => {
      fence(namespace, id, epoch)
      get(namespace, id).versions.push({ version, state })
      add({ ...at(namespace, id), kind: 'version', version })
    },
    changes: async (after, limit, options) => {
      const from = after ? Number(after) : 0
      const taken = stream.filter((change) => positions.get(change)! > from &&
        (options?.namespace === undefined || change.namespace === options.namespace)).slice(0, limit)
      return {
        changes: taken.map((change) => ({ ...change, id: changeId(change) })),
        next: String(taken.length ? positions.get(taken.at(-1)!) : from)
      }
    },
    versionState: async (namespace, id, versionId) =>
      get(namespace, id).versions.find(({ version }) => version.id === versionId)?.state,
    claimClient: async (namespace, id, client, principal) => {
      const claims = get(namespace, id).claims
      const holder = claims.get(client)
      if (holder !== undefined && holder !== principal) {
        return false
      }
      claims.set(client, principal)
      return true
    },
    delete: async (namespace, id, by) => {
      // The lease ended first, with the next epoch: a node still holding the
      // document writes nothing more to it
      const gone = (key: string) =>
        (id !== undefined ? key === keyOf(namespace, id) : key.startsWith(`${namespace}\u0000`))
      for (const [key, lease] of leases) {
        if (gone(key)) {
          leases.set(key, { holder: '', instance: '', address: '', epoch: lease.epoch + 1 })
        }
      }
      for (const key of [...documents.keys()]) {
        const document = documents.get(key)
        if (document && gone(key)) {
          documents.delete(key)
          const { incarnation } = document.meta
          const last = document.history.at(-1)
          const head = last ? { head: { seq: last.seq, hash: last.hash } } : {}
          deleted.set(key, { at: Date.now(), incarnation, ...(by !== undefined ? { by } : {}) })
          const [where, which] = [key.slice(0, key.indexOf('\u0000')), key.slice(key.indexOf('\u0000') + 1)]
          stream = stream.filter((change) => change.namespace !== where || change.document !== which)
          add({
            namespace: where, document: which, incarnation, kind: 'deleted', at: Date.now(),
            ...(by !== undefined ? { by } : {}), ...head
          })
        }
      }
    }
  }
}

// A log entry as the stream gives it: its update is in the log
function withoutUpdate(entry: LogEntry): Omit<LogEntry, 'update'> {
  const { seq, at, layer, actor, paths } = entry
  return { seq, at, layer, actor, ...(paths ? { paths } : {}) }
}
