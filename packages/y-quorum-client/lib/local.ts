// Copies kept on the device: what a person wrote survives a reload, a crash and
// a browser restart, and what the server could not take is kept until the app
// has dealt with it. One database per person; every write to a document's copy
// merges with what is kept, so tabs never overwrite each other's work.
import * as Y from '@y/y'
import type { ActorClaim, Capabilities, Layer } from './protocol'

/** A document's copy: each layer's state as last kept here */
export interface KeptCopy {
  /** The document's type, by name */
  type: string
  /** The life of the id it was kept for: a copy of another is let go */
  incarnation: string
  /** Each layer's state, as a Y.js update */
  states: Partial<Record<Layer, Uint8Array>>
  /** The latest log position known */
  log: number
  /** What the person could do when last opened, for opening offline */
  capabilities?: Capabilities
  /** The layers the type has beside the content */
  layers?: Layer[]
  /**
   * The client ids whose writes are in the copy and not yet stored by the
   * server, across tabs, each from the clock its unsent writes begin at: what
   * to send, and what is the person's own
   */
  writers?: Array<{
    /** The Y.js client id */
    client: number
    /** The clock its unsent writes begin at */
    from: number
  }>
}

/**
 * What the copy cannot carry, kept as rows in the order written: records, and
 * an agent's updates, whose claim must go with them
 */
export type Unsent = {
  /** The document's namespace */
  namespace: string
  /** The document's id */
  id: string
} & (
  | {
    /** An agent's update */
    kind: 'update'
    /** The layer it changes */
    layer: Layer
    /** The Y.js update */
    update: Uint8Array
    /** The agent it is for */
    claim?: ActorClaim
  }
  | {
    /** A record */
    kind: 'record'
    /** The record as it will be sent */
    record: {
      /** The record's kind */
      kind: string
      /** What it says */
      data: unknown
      /** Its id, so it is stored once however often it is sent */
      id: string
      /** Only while the document is at this log position */
      ifSeq?: number
      /** The agent it is for, if any */
      claim?: ActorClaim
    }
  }
)

/**
 * Why work was handed back: the document was deleted, is not there, is no
 * longer the person's to write, was replaced by another of the same id, or the
 * server refused the change itself
 */
export type HandedBackWhy = 'deleted' | 'not-found' | 'no-access' | 'replaced' | 'refused'

/** What a person wrote that the server could not take, kept until the app lets it go */
export interface HandedBack {
  /** Its key in the store, to let it go by */
  key: number
  /** The document's namespace */
  namespace: string
  /** The document's id */
  id: string
  /** The document's type, by name: to start a new document from it */
  type: string
  /** Why it was handed back */
  why: HandedBackWhy
  /** When, in milliseconds since the epoch */
  at: number
  /** What they put in themselves, readable, by field: never anyone else's */
  written: Array<{
    /** The field, as path segments */
    path: string[]
    /** For a text field: the text they wrote, in document order */
    text?: string
    /** For a plain field: the value they set */
    value?: unknown
  }>
  /** The writes as they were made */
  updates: Uint8Array[]
  /** A record that was refused */
  record?: {
    /** The record's kind */
    kind: string
    /** What it said */
    data: unknown
  }
}

/** One person's copies */
export interface PersonStore {
  /** A document's copy, if kept, and its unsent rows in the order written */
  read(namespace: string, id: string): Promise<{
    /** The copy, when one is kept */
    copy?: KeptCopy
    /** The rows not yet sent */
    unsent: Array<Unsent & {
      /** The row's key, to drop it by */
      key: number
    }>
  }>
  /**
   * Keeps a copy, merged with the one kept: what another tab kept stays. With
   * `replace`, after the server refused what the copy held, it replaces it.
   * `stored` are writers whose work the server now has.
   */
  keep(namespace: string, id: string, copy: KeptCopy, options?: { replace?: boolean, stored?: number[] }): Promise<void>
  /** Keeps a row not yet sent; resolves with its key */
  addUnsent(unsent: Unsent): Promise<number>
  /** Lets go of rows the server has stored */
  dropUnsent(keys: number[]): Promise<void>
  /** Lets go of a document's copy and its unsent work */
  letGoOf(namespace: string, id: string): Promise<void>
  /** Keeps work as handed back; its unsent rows go in the same step, never to be sent again */
  handBack(work: Omit<HandedBack, 'key'>, unsent?: number[]): Promise<void>
  /** All work handed back, oldest first */
  handedBack(): Promise<HandedBack[]>
  /** Lets go of work handed back, by its key */
  letGo(key: number): Promise<void>
  /** Lets go of copies unused or beyond the budget, never one with unsent work */
  evict(limits: { budget: number, unusedFor: number, now?: number }): Promise<void>
  /** Deletes everything of the person */
  forget(): Promise<void>
  /** Closes the connection to the store */
  close(): void
}

/** Where copies are kept: one store per person */
export interface LocalStore {
  /** Opens the store of one person, by key, e.g. `person:alice` */
  open(person: string): Promise<PersonStore>
  /** Copies unused for this long are let go, in milliseconds. Default: 30 days. */
  unusedFor: number
  /** Copies beyond this many bytes are let go, the least recently used first. Default: 200 MiB. */
  budget: number
}

/** What `indexedDb()` may be given */
export interface IndexedDbOptions {
  /** Copies unused for this long are let go, in milliseconds. Default: 30 days. */
  unusedFor?: number
  /** Copies beyond this many bytes are let go, least recently used first. Default: 200 MiB. */
  budget?: number
  /** The IndexedDB to use: the browser's by default */
  indexedDB?: IDBFactory
}

const SCHEMA_VERSION = 1
const DAY = 24 * 60 * 60 * 1000

interface CopyRow extends KeptCopy {
  namespace: string
  id: string
  usedAt: number
  size: number
}

/** Copies in IndexedDB, one database per person */
export function indexedDb(options: IndexedDbOptions = {}): LocalStore {
  const factory = options.indexedDB ?? globalThis.indexedDB
  return {
    unusedFor: options.unusedFor ?? 30 * DAY,
    budget: options.budget ?? 200 * 1024 * 1024,
    open: async (person) => {
      const name = `y-quorum:${person}`
      const db = await opened(factory.open(name, SCHEMA_VERSION), (upgraded) => {
        upgraded.createObjectStore('copies', { keyPath: ['namespace', 'id'] })
        const unsent = upgraded.createObjectStore('unsent', { keyPath: 'key', autoIncrement: true })
        unsent.createIndex('document', ['namespace', 'id'])
        upgraded.createObjectStore('handedBack', { keyPath: 'key', autoIncrement: true })
      })
      // Another tab signing the person out deletes the database: let go of it
      // at once, or the deletion waits for this tab to close
      db.onversionchange = () => db.close()
      const run = <T>(stores: string[], mode: IDBTransactionMode, work: (tx: IDBTransaction) => Promise<T> | T) =>
        transaction(db, stores, mode, work)
      const unsentOf = (tx: IDBTransaction, namespace: string, id: string) =>
        request<Array<Unsent & { key: number }>>(
          tx.objectStore('unsent').index('document').getAll([namespace, id]))
      return {
        read: (namespace, id) => run(['copies', 'unsent'], 'readonly', async (tx) => {
          const row = await request<CopyRow | undefined>(tx.objectStore('copies').get([namespace, id]))
          const unsent = await unsentOf(tx, namespace, id)
          return { ...(row ? { copy: copyOf(row) } : {}), unsent }
        }),
        keep: (namespace, id, copy, { replace = false, stored = [] } = {}) => run(['copies'], 'readwrite', async (tx) => {
          const store = tx.objectStore('copies')
          const kept = await request<CopyRow | undefined>(store.get([namespace, id]))
          // Merged with what another tab kept, of the same incarnation
          const states: Partial<Record<Layer, Uint8Array>> = { ...copy.states }
          if (kept && kept.incarnation === copy.incarnation && !replace) {
            for (const [layer, state] of Object.entries(kept.states) as Array<[Layer, Uint8Array]>) {
              const mine = states[layer]
              states[layer] = mine ? Y.mergeUpdates([state, mine]) : state
            }
          }
          const size = Object.values(states).reduce((sum, state) => sum + (state?.length ?? 0), 0)
          const same = kept && kept.incarnation === copy.incarnation && !replace
          const log = same ? Math.max(kept.log, copy.log) : copy.log
          // Another tab's writers stay until it says they are stored
          const mine = copy.writers ?? []
          const writers = [
            ...(same ? kept.writers ?? [] : []).filter(({ client }) =>
              !stored.includes(client) && !mine.some((writer) => writer.client === client)),
            ...mine
          ]
          store.put({ ...copy, states, log, writers, namespace, id, usedAt: Date.now(), size } satisfies CopyRow)
        }),
        addUnsent: (unsent) => run(['unsent'], 'readwrite', (tx) =>
          request<number>(tx.objectStore('unsent').add(unsent) as IDBRequest<number>)),
        dropUnsent: (keys) => run(['unsent'], 'readwrite', (tx) => {
          for (const key of keys) {
            tx.objectStore('unsent').delete(key)
          }
        }),
        letGoOf: (namespace, id) => run(['copies', 'unsent'], 'readwrite', async (tx) => {
          tx.objectStore('copies').delete([namespace, id])
          for (const row of await unsentOf(tx, namespace, id)) {
            tx.objectStore('unsent').delete(row.key)
          }
        }),
        handBack: (work, unsent = []) => run(['handedBack', 'unsent'], 'readwrite', async (tx) => {
          for (const key of unsent) {
            tx.objectStore('unsent').delete(key)
          }
          await request(tx.objectStore('handedBack').add(work))
        }),
        handedBack: () => run(['handedBack'], 'readonly', (tx) =>
          request<HandedBack[]>(tx.objectStore('handedBack').getAll())),
        letGo: (key) => run(['handedBack'], 'readwrite', (tx) => {
          tx.objectStore('handedBack').delete(key)
        }),
        evict: ({ budget, unusedFor, now = Date.now() }) => run(['copies', 'unsent'], 'readwrite', async (tx) => {
          const copies = (await request<CopyRow[]>(tx.objectStore('copies').getAll()))
            .sort((a, b) => a.usedAt - b.usedAt)
          let total = copies.reduce((sum, copy) => sum + copy.size, 0)
          for (const copy of copies) {
            const unused = copy.usedAt < now - unusedFor
            if (!unused && total <= budget) {
              continue
            }
            // A copy with work not yet stored is never let go: in it, or in rows beside it
            if (copy.writers?.length || (await unsentOf(tx, copy.namespace, copy.id)).length) {
              continue
            }
            tx.objectStore('copies').delete([copy.namespace, copy.id])
            total -= copy.size
          }
        }),
        forget: async () => {
          db.close()
          await request(factory.deleteDatabase(name))
        },
        close: () => db.close()
      }
    }
  }
}

function copyOf(row: CopyRow): KeptCopy {
  const { type, incarnation, states, log, capabilities, layers, writers } = row
  return {
    type, incarnation, states, log,
    ...(capabilities ? { capabilities } : {}), ...(layers ? { layers } : {}), ...(writers ? { writers } : {})
  }
}

function request<T>(req: IDBRequest<T> | IDBOpenDBRequest): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result as T)
    req.onerror = () => reject(req.error ?? new Error('y-quorum: IndexedDB failed'))
  })
}

function opened(req: IDBOpenDBRequest, upgrade: (db: IDBDatabase) => void): Promise<IDBDatabase> {
  req.onupgradeneeded = () => upgrade(req.result)
  return request<IDBDatabase>(req)
}

// One transaction: what the work reads and writes is all of it or none
function transaction<T>(
  db: IDBDatabase, stores: string[], mode: IDBTransactionMode, work: (tx: IDBTransaction) => Promise<T> | T
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(stores, mode)
    let result: T
    tx.oncomplete = () => resolve(result)
    tx.onerror = () => reject(tx.error ?? new Error('y-quorum: IndexedDB failed'))
    tx.onabort = () => reject(tx.error ?? new Error('y-quorum: IndexedDB transaction aborted'))
    Promise.resolve(work(tx)).then((value) => {
      result = value
    }, (error: unknown) => {
      tx.abort()
      reject(error instanceof Error ? error : new Error(String(error)))
    })
  })
}

/**
 * What a person wrote, readable: the text and values in the given items, by
 * field, as attribute names from the root down, in the order the document
 * has them, one line for each block. Nothing around them.
 */
export function writtenIn(root: Y.Node, mine: Y.IdSet): HandedBack['written'] {
  type Found = { path: string[], lines: string[], value?: unknown, valued: boolean }
  const found = new Map<string, Found>()
  const at = (path: string[]) => {
    const key = path.join('\u0000')
    let entry = found.get(key)
    if (!entry) {
      entry = { path, lines: [], valued: false }
      found.set(key, entry)
    }
    return entry
  }
  const walk = (node: Y.Node, path: string[]) => {
    const { _map: attributes, _start: first } = node as unknown as NodeItems
    for (const [key, item] of attributes) {
      if (item.deleted) {
        continue
      }
      if (item.content instanceof Y.ContentType) {
        walk(item.content.type as Y.Node, [...path, key])
      } else if (item.content instanceof Y.ContentAny && mine.hasId(item.id)) {
        const entry = at([...path, key])
        entry.value = item.content.arr[0]
        entry.valued = true
      }
    }
    // The node's own text, in order; a node inside it is a block of its own
    let line = ''
    for (let item = first; item; item = item.right) {
      if (item.deleted) {
        continue
      }
      if (item.content instanceof Y.ContentString && mine.hasId(item.id)) {
        line += item.content.str
      } else if (item.content instanceof Y.ContentType) {
        walk(item.content.type as Y.Node, path)
      }
    }
    if (line) {
      at(path).lines.push(line)
    }
  }
  walk(root, [])
  return [...found.values()].map(({ path, lines, value, valued }) => ({
    path, ...(lines.length ? { text: lines.join('\n') } : {}), ...(valued ? { value } : {})
  }))
}

// What a Y.js node holds, in order: its attributes, and its items from the first
interface NodeItems {
  _map: Map<string, Y.Item>
  _start: Y.Item | null
}
