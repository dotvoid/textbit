import type * as Y from '@y/y'
import type { IncomingMessage } from 'node:http'
import type {
  Capabilities, DocumentRecord, Layer, Limits, Person, Presence, Principal, ReasonCode, VersionInfo
} from '@dotvoid/y-quorum-client/protocol'
import type { CommentThread, Path, TypeDefinition, Unreviewed } from '@dotvoid/y-quorum-client/model'
import type { TBPluginDefinition } from '@dotvoid/textbit/headless'
import type { ActorKeys, HistoryEntry, HistoryKind } from './history'

/** Who made a change: the principal, and whom it acted for */
export interface Actor {
  /** Who did it: a person, an agent or a service */
  principal: Principal
  /** The person an agent or service acted for */
  onBehalfOf?: Principal
  /** The agent's run, when it says */
  run?: string
  /** The model, as the agent claims it: never verified */
  model?: string
}

/** What `authenticate` returns: who this is, and where they may go */
export interface Authenticated {
  /** Who the token belongs to */
  principal: Principal
  /** The namespaces the principal may enter, or all */
  namespaces: string[] | '*'
  /** Whether agents may work through this connection, claiming to act for the principal. Default: `true` for people. */
  agents?: boolean
  /**
   * When the authentication runs out, in milliseconds since the epoch. The
   * connection is then closed as unauthenticated, unless a fresh token came
   * first; a client with a token function asks it for one and comes back.
   */
  expiresAt?: number
}

/**
 * A document's content, read only: what a policy decides by. Nothing it does
 * changes the document.
 */
export interface ContentView {
  /**
   * What is at a dot path, as JSON: a plain value as it is, an object as an
   * object, a list as an array of its items in order, a text field as
   * textbit's value. `undefined` where nothing is. List items by key, as in
   * paths: `tasks.#check.done`, or by segments where a key holds a dot:
   * `['images', '#a.jpg', 'caption']`.
   */
  get(path: string | Path): unknown
}

/** What the server asks a policy */
export interface PolicyContext {
  /** Who is asking, and whom they act for */
  actor: Actor
  /** The principal's roles on this document, from `authorize` */
  roles: string[]
  /** The layer asked about: `content`, `comments` or `suggestions` */
  layer: string
  /** The document's content as it is now, to read */
  content: ContentView
  /** For a write: the content as it would be after it */
  next?: ContentView
  /** For a write: the paths it changes. Absent when asking what a connection may do in general. */
  paths?: Path[]
}

/**
 * Decides what may be done in a document. Pure and synchronous: the server
 * asks again for every open connection whenever the content changes, so a
 * document that becomes read-only is read-only for everyone at once.
 */
export type Policy = (context: PolicyContext) => Capabilities

/** A document type on the server: the shared definition, and the server's rules for it */
export interface ServerType extends TypeDefinition {
  /** What each caller may do in documents of the type. Default: editors and owners write. */
  policy?: Policy
}

/** One change in a document's log */
export interface LogEntry {
  /** Its position in the document's log, from 1 */
  seq: number
  /** When it was stored, in milliseconds since the epoch */
  at: number
  /** The layer it changed */
  layer: Layer
  /** Who made it, by key: names are in the register */
  actor: ActorKeys
  /** The Y.js update, as stored */
  update: Uint8Array
  /**
   * What it changed, relative to its layer: in the content and the
   * suggestions, paths of the type's fields (`['title']`, `['items', '#a1']`);
   * in the comments, a thread's id. Given for every write, a person's, an
   * agent's, code's and a repair's alike; empty when nothing anyone sees
   * changed. Absent, a reader takes it that anything may have changed: older
   * entries, and stores that do not keep them.
   */
  paths?: Path[]
  /**
   * How the write enters the history, kept so that a node sealing it later,
   * after the one that stored it went away, seals it as it was written. Never
   * part of a hash; absent in entries stored before it was kept.
   */
  context?: WriteContext
  /** The lease's epoch it was stored under, on more than one node: a change shows a change of hands */
  epoch?: number
}

/** How a write enters the history, and where it came from */
export interface WriteContext {
  /** What sort of change it is */
  kind: HistoryKind
  /** What it refers to, e.g. the version a restore restored */
  refs?: Record<string, string>
  /** The connection it came over, when there was one */
  connection?: string
  /** Whether it was written in the content as a suggestion was accepted from the fork */
  echoed?: boolean
  /** The node that passed it on from its client, when it came through another node */
  via?: string
}

/** What storage keeps of a document besides its log */
export interface StoredMeta {
  /** The document's type */
  type: string
  /** Made anew each time a document is created: tells one life of an id from another */
  incarnation: string
  /** When it was created, in milliseconds since the epoch */
  createdAt: number
  /**
   * When it last changed, in milliseconds since the epoch: the time of the
   * latest write stored, or its creation. A store keeps it on the document,
   * for retention, audits and listing to query. Not given to `create`.
   */
  updatedAt?: number
}

/** What a checkpoint keeps: the whole of a document at a log position */
export interface Checkpoint {
  /** The state of each layer */
  states: Partial<Record<Layer, Uint8Array>>
  /** For a type with history: who wrote what in each layer, Y.js ContentMaps encoded */
  attributions?: Partial<Record<Layer, Uint8Array>>
  /** The content people have reviewed, a Y.js IdSet encoded */
  reviewed?: Uint8Array
}

/** A document as storage gives it back */
export interface StoredDocument {
  /** What is kept beside the log */
  meta: StoredMeta
  /** The latest checkpoint, and the log position it is at */
  checkpoint?: Checkpoint & {
    /** The log position the checkpoint holds everything up to */
    seq: number
  }
  /** The log after the checkpoint */
  entries: LogEntry[]
  /** Its records, oldest first */
  records: DocumentRecord[]
  /** For a type with history: its versions, oldest first, without their content */
  versions?: VersionInfo[]
  /** For a type with history: the last entry of its history, which the next one follows */
  historyHead?: {
    /** The entry's position in the history */
    seq: number
    /** Its hash, which the next entry names */
    hash: string
    /** The last log position it folds */
    to: number
  }
}

/**
 * Where documents are kept. Small on purpose, so adapters are easy to write:
 * memory, SQLite and a host's own are included.
 *
 * The log is the stream of what happened: a document created, a log entry, a
 * record, a version, a document deleted. A store that keeps the stream for
 * readers gives each of those rows a position across documents, written in
 * the same transaction as the row, so it exists exactly when the row does,
 * and a reader never passes a row committed after one it has read. With
 * one writer at a time (SQLite), positions in commit order do; where
 * transactions overlap (Postgres), the position is the transaction's id and
 * an order within it, and a reader reads only transactions older than the
 * oldest still open. Ids for those who need them:
 * `incarnation:created`, `incarnation:log:seq`, `incarnation:record:seq`,
 * `incarnation:version:id`, `incarnation:deleted`.
 */
export interface Storage {
  /** A document as stored: its meta, checkpoint, log after it and records; nothing when none */
  load(namespace: string, id: string): Promise<StoredDocument | undefined>
  /**
   * Creates a document from its first checkpoint: `exists` when there is one
   * by that id, `deleted` when there was one, and nothing is written. An id is
   * never used twice.
   */
  create(namespace: string, id: string, meta: StoredMeta, checkpoint: Checkpoint): Promise<CreatedAs>
  /**
   * Adds writes to the log. `epoch` is the lease the writing node holds, or
   * nothing on a single node: a store that keeps leases must refuse a write
   * from an older one with a `StaleLease`, so a node that lost a document
   * cannot write it. Such a store says so with `fencing`.
   * `records` belong with the writes, e.g. the record of a status change: kept
   * with them or not at all.
   */
  append(
    namespace: string,
    id: string,
    entries: LogEntry[],
    epoch: number | undefined,
    records?: DocumentRecord[]
  ): Promise<void>
  /** Keeps the whole of a document at a log position; fenced by `epoch` as `append` is */
  checkpoint(namespace: string, id: string, checkpoint: Checkpoint, seq: number, epoch: number | undefined): Promise<void>
  /** Keeps a record; fenced by `epoch` as `append` is */
  appendRecord(namespace: string, id: string, record: DocumentRecord, epoch: number | undefined): Promise<void>
  /** The log, from a position on: who changed what, kept whole whatever was checkpointed */
  log(namespace: string, id: string, from?: number): Promise<LogEntry[]>
  /** Keeps a version: what it is, and the content's state at it; fenced by `epoch` as `append` is */
  addVersion(namespace: string, id: string, version: VersionInfo, state: Uint8Array, epoch: number | undefined): Promise<void>
  /** Adds entries to a document's history, in order; fenced by `epoch` as `append` is */
  appendHistory(namespace: string, id: string, entries: HistoryEntry[], epoch: number | undefined): Promise<void>
  /** A document's history, after an entry on; at most `limit` entries when given */
  history(namespace: string, id: string, from?: number, limit?: number): Promise<HistoryEntry[]>
  /** The content's state at a version */
  versionState(namespace: string, id: string, versionId: string): Promise<Uint8Array | undefined>
  /**
   * Claims a Y.js client id for a principal, by its key (`person:alice`);
   * false when another principal holds it
   */
  claimClient(namespace: string, id: string, client: number, principal: string): Promise<boolean>
  /**
   * Retention: drops what is older than `before` (milliseconds) and kept
   * elsewhere: the log's writes up to `upTo`, a checkpoint holding them, and
   * the history's payloads, whose hashes stay in the chain. A store that
   * keeps the stream adds a `pruned` change, so a reader behind what was
   * pruned is told, and reads the document whole rather than missing writes.
   */
  prune?(namespace: string, id: string, limits: { before: number, upTo: number }): Promise<void>
  /**
   * The stream across documents: what happened after `after` (a cursor from
   * an earlier call; nothing for the beginning), in order, at most `limit`.
   * `next` is the cursor to go on from, the same when nothing is new yet. Only
   * what is committed for good is given: a row a slower transaction will
   * still write is never passed.
   */
  changes?(after: string | undefined, limit: number, options?: { namespace?: string }): Promise<{
    /** The changes, in order */
    changes: Change[]
    /** The cursor to read on from */
    next: string
  }>
  /** Where a consumer of the stream is, as it last said: a cursor of `changes` */
  position?(consumer: string): Promise<string | undefined>
  /**
   * Keeps where a consumer of the stream is, for it to go on from. Given
   * `holder`, only while that process holds the consumer (see
   * `holdConsumer`): answers whether it was kept.
   */
  keepPosition?(consumer: string, position: string, holder?: string): Promise<boolean>
  /**
   * Holds a consumer of the stream for one process, `holder`, for `ttl`
   * milliseconds, unless another holds it: so one process follows it while
   * the others wait to take over. Answers whether `holder` holds it now.
   */
  holdConsumer?(consumer: string, holder: string, ttl: number): Promise<boolean>
  /** Lets a consumer go, for another process to take at once */
  releaseConsumer?(consumer: string, holder: string): Promise<void>
  /**
   * The register: names for the keys a document's log, records, versions,
   * comments and history use, e.g. `person:alice`. The only place names are
   * stored, so a person can be erased.
   */
  addPeople(namespace: string, id: string, people: Record<string, Person>): Promise<void>
  /** A document's register: the names for its keys */
  people(namespace: string, id: string): Promise<Record<string, Person>>
  /** Removes someone from every document's register */
  erasePerson(key: string): Promise<void>
  /**
   * Who holds a client id, by key, without claiming it: so ids are claimed
   * only by writes that are taken
   */
  clientHolder?(namespace: string, id: string, client: number): Promise<string | undefined>
  /**
   * For more than one node: holds a document for a node, unless another holds
   * it already. A lease is held while its holder is alive: while the node, as
   * the instance that took it, keeps its heartbeat (see `heartbeat`), which this
   * call also renews for `ttl` milliseconds. Taken, with the next epoch, when
   * nobody holds it, it was let go, or its holder is no longer alive or has
   * restarted; kept, epoch and all, by its holder asking again. Answers who holds
   * it now, where it is reached, and the epoch, which grows whenever it changes hands.
   */
  lease?(namespace: string, id: string, node: LiveNode, ttl: number): Promise<Lease>
  /**
   * Keeps a node alive for `ttl` milliseconds, and with it every lease it
   * holds: one call a round, however many documents it has. Answers which of
   * `held` it no longer holds, at that epoch: taken by another, let go, or deleted.
   */
  heartbeat?(
    node: LiveNode,
    ttl: number,
    held: Array<{ namespace: string, id: string, epoch: number }>
  ): Promise<Array<{
    /** The document's namespace */
    namespace: string
    /** The document's id */
    id: string
  }>>
  /**
   * That every write refuses an older `epoch` with a `StaleLease`. Required,
   * with `lease`, for more than one node: without it two nodes could both
   * write one document.
   */
  fencing?: boolean
  /** Who holds a document now, without taking it: nothing when nobody ever has */
  leaseOf?(namespace: string, id: string): Promise<Lease | undefined>
  /** The nodes alive that hold documents of a namespace, each once: for presence across nodes */
  holdersIn?(namespace: string): Promise<Array<{
    /** The node, as `LiveNode.id` */
    holder: string
    /** Where other nodes reach it, as `LiveNode.address` */
    address: string
  }>>
  /** Lets a document go, for another node to take at once */
  releaseLease?(namespace: string, id: string, node: string): Promise<void>
  /**
   * Deletes a document, or a whole namespace. A storage that keeps leases ends
   * the lease first with the next epoch, so a node still holding the document
   * writes nothing more to it; leases themselves are never deleted. Keeps that
   * each document was deleted, when and by whom (a key, e.g. `person:alice`,
   * when known), nothing of its content: `create` refuses its id after.
   */
  delete(namespace: string, id?: string, by?: string): Promise<void>
  /**
   * Called a while after a document's content or comments last changed, while
   * it is open: for a storage that keeps the document as JSON
   */
  settled?(document: SettledDocument): Promise<void>
  /** Called when a document is unloaded: a chance to store what was waiting */
  unloaded?(document: SettledDocument & { state: Uint8Array }): Promise<void>
  /** Closes connections and files, when the server closes */
  close?(): Promise<void>
}

/** A document as JSON at a log position, for a storage that keeps it so */
export interface SettledDocument {
  /** The namespace it is in */
  namespace: string
  /** Its id in the namespace */
  id: string
  /** Its type */
  type: string
  /** Its content as JSON */
  json: Record<string, unknown>
  /** Its comment threads, oldest first */
  comments: CommentThread[]
  /** The log position the JSON is at: within one incarnation, a later one is newer */
  seq: number
  /** Made anew when the document is: a seq from another incarnation is not comparable */
  incarnation: string
}

/**
 * One row of the stream, with an id that stays the same however often it is
 * read: `incarnation:created`, `incarnation:log:seq`, `incarnation:record:seq`,
 * `incarnation:version:id`, `incarnation:pruned:upTo`, `incarnation:deleted`.
 * A log entry comes without its update, which `Storage.log` has.
 */
export type Change = ChangeOf & {
  /** The id it is known by, the same however often it is read */
  id: string
}

/** A change, without its id: what a store reads */
export type ChangeOf = {
  /** The document's namespace */
  namespace: string
  /** The document's id */
  document: string
  /** The life of the document it belongs to */
  incarnation: string
} & (
  | {
    /** The document was created */
    kind: 'created'
    /** Its type */
    type: string
    /** When, in milliseconds since the epoch */
    at: number
  }
  | {
    /** A write was stored */
    kind: 'log'
    /** The log entry, without its update */
    entry: Omit<LogEntry, 'update'>
  }
  | {
    /** A record was kept */
    kind: 'record'
    /** The record */
    record: DocumentRecord
  }
  | {
    /** A version was made */
    kind: 'version'
    /** What the version is */
    version: VersionInfo
  }
  | {
    /**
     * An entry was added to its history: everything of it but its payload, so
     * a reader can keep heads, and check the chain, outside the store
     */
    kind: 'history'
    /** The entry, without its payload */
    entry: Omit<HistoryEntry, 'payload'>
  }
  | {
    /** The log up to `upTo` was pruned: a reader that had not read it reads the document whole */
    kind: 'pruned'
    /** The last log position pruned */
    upTo: number
    /** When, in milliseconds since the epoch */
    at: number
  }
  | {
    /** The document was deleted */
    kind: 'deleted'
    /** When, in milliseconds since the epoch */
    at: number
    /** Who deleted it, by key, when known */
    by?: string
    /**
     * For a type with history: the last entry of its history when it was
     * deleted, so what was destroyed can be proven against a head kept elsewhere
     */
    head?: {
      /** The entry's place in the history */
      seq: number
      /** The entry's hash, as `verifyHistory` checks it */
      hash: string
    }
  }
)

/** The id a change is known by */
export function changeId(change: ChangeOf): string {
  const of = change.incarnation
  switch (change.kind) {
    case 'created': return `${of}:created`
    case 'log': return `${of}:log:${change.entry.seq}`
    case 'record': return `${of}:record:${change.record.seq}`
    case 'version': return `${of}:version:${change.version.id}`
    case 'history': return `${of}:history:${change.entry.seq}`
    case 'pruned': return `${of}:pruned:${change.upTo}`
    case 'deleted': return `${of}:deleted`
  }
}

/** What `Storage.create` did */
export type CreatedAs = 'created' | 'exists' | 'deleted'

/** How `server.create` makes a document */
export interface CreateOptions {
  /** Who made it, named in its history and register; otherwise the system */
  actor?: Actor
  /**
   * A document already there of the same type is an answer, not a refusal:
   * `{ ok: true, existed: true }`, so a create tried again is safe
   */
  ifAbsent?: boolean
}

import type { CreateResult } from '@dotvoid/y-quorum-client/protocol'
export type { CreateResult }

/** A server node, as other nodes reach it */
export interface Node {
  /** Its id, unique among the nodes */
  id: string
  /** Where other nodes reach it, e.g. `ws://10.0.0.5:1234` */
  address: string
}

/** A node as the store sees it: one start of it, so a restarted node is told apart */
export interface LiveNode extends Node {
  /** Made anew each time the server starts */
  instance: string
}

/** Who holds a document */
export interface Lease {
  /** The id of the node that holds it */
  holder: string
  /** Where that node is reached */
  address: string
  /** Grows each time the document changes hands: a write with an older one is refused */
  epoch: number
  /**
   * Milliseconds since the epoch until which its holder is alive, by its
   * heartbeat; 0 when nobody holds it, or its holder is no longer alive
   */
  until: number
}

/** A write from a node whose lease on the document was taken over */
export class StaleLease extends Error {
  constructor(namespace: string, id: string) {
    super(`y-quorum: the lease on ${namespace}/${id} has passed to another node`)
    this.name = 'StaleLease'
  }
}

/** A document as `read` gives it */
export interface DocumentRead {
  /** Its content as JSON */
  json: Record<string, unknown>
  /** The log position the JSON is at, e.g. for a published copy to name */
  seq: number
  /** The life of the document the position belongs to */
  incarnation: string
  /** When it last changed, in milliseconds since the epoch */
  updatedAt: number
}

/** The server as one caller, see `QuorumServer.as` */
export interface ScopedServer {
  /** The caller */
  readonly principal: Principal
  /** As the caller; refused with `not-found` outside their namespaces or roles */
  transact(namespace: string, id: string, change: (content: Y.Node) => void, options?: TransactOptions): Promise<TransactResult>
  /** Nothing when the caller may not read it */
  read(namespace: string, id: string): Promise<DocumentRead | undefined>
  /** As the caller; throws when they may not */
  appendRecord(namespace: string, id: string, kind: string, data: unknown): Promise<DocumentRecord>
  /**
   * Creates a document as the caller: within their namespaces, with roles
   * `authorize` gives them for it (asked with its type), and only where the
   * type's policy lets them write it as it would be, without a policy editors
   * and owners. They are named as who made it, with `onBehalfOf` when a
   * service makes it for a person.
   */
  create(
    namespace: string,
    id: string,
    type: string,
    initial?: Record<string, unknown>,
    options?: { ifAbsent?: boolean, onBehalfOf?: Principal }
  ): Promise<CreateResult>
}

/** What `transact` takes besides the change */
export interface TransactOptions {
  /**
   * Records that belong with the change, e.g. the record of a status change:
   * judged by what the actor may do before it, and stored with it or not at all
   */
  records?: Array<{
    /** The record's kind, one the type allows */
    kind: string
    /** Its data, checked against the kind */
    data: unknown
  }>
  /**
   * Only when the document is still at this log position, e.g. the one an
   * approver saw: otherwise refused with `conflict`
   */
  ifSeq?: number
}

/** What `transact` did: the log position it reached, or why it was refused */
export type TransactResult =
  | {
    /** Taken */
    ok: true
    /** The log position the document is at after it */
    seq: number
    /** The records stored with it */
    records: DocumentRecord[]
  }
  | {
    /** Refused */
    ok: false
    /** Why, for code */
    code: ReasonCode
    /** Why, for people */
    reason: string
  }

/** Where an error reported to `onError` happened */
export interface ErrorContext {
  /** What the server was doing, e.g. `authenticate`, `settle`, `renew-lease` */
  during: string
  /** The namespace of the document concerned, if any */
  namespace?: string
  /** The id of the document concerned, if any */
  id?: string
}

/** What `createServer` takes */
export interface ServerOptions {
  /**
   * Errors the server deals with itself and goes on: a token that could not be
   * checked, a host's store that failed, a lease that could not be renewed.
   * Default: `console.error`.
   */
  onError?(error: unknown, context: ErrorContext): void
  /** The document types it serves */
  types: ServerType[]
  /** Where documents are kept, e.g. `sqlite()`, `postgres()` or `host()` */
  storage: Storage
  /** Who a token belongs to; nothing to refuse it */
  authenticate(token: string, request?: IncomingMessage): Promise<Authenticated | null> | Authenticated | null
  /**
   * The principal's roles on a document, e.g. `['editor']`; nothing when the
   * principal may not see it at all. Default: `['editor']` everywhere they may
   * enter.
   */
  authorize?(context: { principal: Principal, namespace: string, id: string, type: string }): Promise<string[] | null> | string[] | null
  /**
   * Typed functions clients call. `server` works as the caller, within the
   * namespaces they may enter and the roles `authorize` gives them.
   */
  rpc?: Record<string, (args: unknown, context: { principal: Principal, auth: Authenticated, server: ScopedServer }) => unknown>
  /**
   * Called when a client saves: the content at a log position the client
   * named. Runs outside the document's queue; the client's `save()` resolves
   * once it has, and rejects when it throws.
   */
  onSave?(event: {
    namespace: string
    id: string
    seq: number
    label?: string
    actor: Actor
    json: Record<string, unknown>
    /** For a type with history: the version the save made */
    version?: VersionInfo
  }): void | Promise<void>
  /** Sizes and rates a connection is held to; each defaults when not given */
  limits?: Partial<Limits>
  /**
   * What others see of someone in presence and awareness, beside their kind
   * and id. Default: their name. Return `{}` to show keys only.
   */
  presence?(principal: Principal): Omit<Presence, 'kind' | 'id'>
  /**
   * More than one node: this node, as the others reach it. With a storage that
   * keeps leases, each document is held by one node at a time, and the others
   * pass its frames on to it. Every node needs the same `nodeSecret`.
   */
  node?: Node
  /**
   * Signs the history's head at every checkpoint and version, for an audit:
   * with the signature in the chain, rewriting history takes the key, not only
   * access to the store. E.g. an Ed25519 key with `crypto.sign(null, message, key)`.
   */
  signer?: {
    /** Names the key, so a checker knows which public key to use */
    keyId: string
    /** Signs a history head */
    sign(message: Uint8Array): Uint8Array | Promise<Uint8Array>
  }
  /** The secret the nodes share, to speak for clients to each other */
  nodeSecret?: string
  /**
   * For nodes that reach each other over `wss`: a certificate authority of
   * your own (`ca`), and a client certificate (`cert`, `key`) where the other
   * nodes ask for one
   */
  nodeTls?: import('./cluster').NodeTls
  /**
   * Milliseconds a node stays alive, and holds its documents, without a
   * heartbeat; it beats every third of it. A dead node's documents move after
   * it. Default: 5000.
   */
  leaseTtl?: number
  /**
   * How many documents this server holds loaded at most. Past it, documents
   * nobody has open are let go at once to make room, and an opening that
   * still finds none is closed as `unavailable`, for the client to try again.
   * Code's `transact` and `read` are not held to it. Default: 10000.
   */
  maxDocuments?: number
  /**
   * What one namespace may take of a node, so that no tenant crowds out the
   * others: the same for every namespace, or by namespace. Counted per node.
   * Defaults: a tenth of `maxDocuments` loaded, 200 writes a second, 64 MiB a document.
   */
  quota?: Partial<Quota> | ((namespace: string) => Partial<Quota>)
  /**
   * Documents being loaded at once; past it, an opening is closed as
   * `unavailable`, to come back later. Keeps a node that takes over many
   * documents together from falling over. Default: 32.
   */
  maxLoading?: number
  /** Milliseconds a new connection has to say HELLO before it is closed. Default: 10000. */
  helloTimeout?: number
  /**
   * Connections at once, relays from other nodes included; past it, a new one
   * is closed at once with 1013, to come back later. Default: 20000.
   */
  maxConnections?: number
  /**
   * HELLOs whose token is being checked at once; past it, a HELLO is refused
   * as `unavailable`, to come back later. Default: 200.
   */
  maxGreetings?: number
  /**
   * Milliseconds `authenticate` and `authorize` have to answer; past it, as
   * if they had thrown: the token or document could not be checked, and the
   * client tries again. Default: 10000.
   */
  authTimeout?: number
  /** Milliseconds a document stays loaded after the last connection leaves. Default: 5000. */
  idle?: number
  /** Log entries between checkpoints. Default: 200. */
  checkpointEvery?: number
  /**
   * Milliseconds after the last change before a storage that keeps JSON (`host`)
   * is given an open document; under steady writes, at most five times as long
   * after the first. Default: 2000.
   */
  settleAfter?: number
  /**
   * The plugins of text fields, by the name a field gives in `text({ plugins })`,
   * `default` for none: what repairs and checks of text fields go by. Give the
   * ones the editors have. Without, core's rules alone.
   */
  plugins?: Record<string, TBPluginDefinition[]>
  /**
   * Milliseconds after a person's write before what it broke is repaired; under
   * steady writes, at most five times as long after the first. Default: 100.
   */
  repairAfter?: number
}

/** The server */
/** What one namespace may take of a node: see `ServerOptions.quota` */
export interface Quota {
  /** Documents loaded on the node; past it, opening another is refused as `over-limit` */
  documents: number
  /** Writes a second, from all its connections; past it, writes wait their turn, none refused */
  writesPerSecond: number
  /** Bytes a document may grow to; a write past it is refused as `over-limit`, nothing of it stored */
  documentBytes: number
}

/** A snapshot of what one node is doing, for an operator: see `QuorumServer.stats` */
export interface ServerStats {
  /** Documents on this node */
  documents: {
    /** Documents held in memory */
    loaded: number
    /** Documents being loaded for an opening */
    loading: number
  }
  /** WebSocket connections */
  connections: {
    /** Connections from clients, relays from other nodes included */
    open: number
    /** Of them, relays and links from other nodes */
    fromNodes: number
    /** Relays this node keeps to other nodes, for its clients */
    relays: number
  }
  /** Appends to the log, since the server started */
  appends: {
    /** Appends made */
    count: number
    /** Appends the store refused or that failed */
    failed: number
    /** Of the failed, those refused because the lease had passed to another node */
    stale: number
    /** Milliseconds, over the latest appends */
    p50: number
    /** Milliseconds, over the latest appends */
    p99: number
  }
  /** The namespaces with the most documents loaded and openings here, busiest first */
  namespaces: Array<{
    /** The namespace */
    namespace: string
    /** Its documents loaded here */
    documents: number
    /** Openings of them, by clients connected here */
    openings: number
  }>
  /** With more than one node: its heartbeat */
  heartbeat?: {
    /** Milliseconds since the last heartbeat that got through was sent: past `leaseTtl`, it steps down */
    age: number
    /** Whether it has stepped down, cut off from its store */
    steppedDown: boolean
  }
}

/** A y-quorum server, as `createServer` makes it */
export interface QuorumServer {
  /**
   * Serves WebSockets on an HTTP server's upgrades: those to `path` only, when
   * given, leaving the others to the server's other listeners; else all of them.
   * With more than one node, a node's address then includes the path.
   */
  attach(server: import('node:http').Server, options?: { path?: string }): void
  /** Starts an HTTP server of its own */
  listen(port: number): Promise<import('node:http').Server>
  /**
   * Creates a document of a type, filled from JSON checked against the type.
   * Answers rather than throws, but for storage that fails.
   */
  create(
    namespace: string,
    id: string,
    type: string,
    initial?: Record<string, unknown>,
    options?: CreateOptions
  ): Promise<CreateResult>
  /**
   * Changes a document from code in this process, as an actor, through the
   * same rules as everyone else. The change is made on a copy and sent
   * through the write pipeline. Refused, with `not-found`, when `authorize`
   * gives the actor nothing on the document.
   */
  transact(namespace: string, id: string, actor: Actor, change: (content: Y.Node) => void, options?: TransactOptions): Promise<TransactResult>
  /** A document's content as JSON, at a log position of an incarnation */
  read(namespace: string, id: string): Promise<DocumentRead | undefined>
  /**
   * The server as one caller: within the namespaces they may enter, and with
   * the roles `authorize` gives them. What `rpc` handlers get as `server`.
   */
  as(auth: Authenticated): ScopedServer
  /** A document's comment threads, oldest first */
  comments(namespace: string, id: string): Promise<CommentThread[] | undefined>
  /** What agents wrote that is still in a document and no person has reviewed: for a publishing gate */
  unreviewed(namespace: string, id: string): Promise<Unreviewed[] | undefined>
  /**
   * A document's history as JSON Lines, every entry chained to the one before:
   * check it with `verifyHistory`
   */
  exportHistory(namespace: string, id: string): AsyncIterable<string>
  /**
   * Appends a record from code in this process, for an actor: checked as a
   * client's record is, by `authorize`, the policy and the type's record kinds
   */
  appendRecord(namespace: string, id: string, actor: Actor, kind: string, data: unknown): Promise<DocumentRecord>
  /** Sends a host's message to every client that has the document open */
  send(namespace: string, id: string, message: unknown): void
  /**
   * Retention: drops a document's changes older than `before` (milliseconds)
   * from the log and the history's payloads, keeping its checkpoint, its
   * versions and the history's chain of hashes. Time travel then reaches only
   * versions and the time after `before`.
   */
  prune(namespace: string, id: string, before: number): Promise<void>
  /** The register: names for the keys a document's stored entries use */
  people(namespace: string, id: string): Promise<Record<string, Person>>
  /**
   * Erases someone's name from every document's register, e.g. `person:alice`.
   * What they did stays, named by key only; clients see the key from their
   * next opening.
   */
  erasePerson(key: string): Promise<void>
  /**
   * Asks `authorize` again for every open document that matches: roles changed
   * in the host take effect now, not at the next token. Openings no longer
   * allowed to read are closed. On this node only.
   */
  reauthorize(match?: { namespace?: string, id?: string, principal?: string }): Promise<void>
  /**
   * Closes every connection of a principal, by key (`person:alice`), as
   * unauthenticated. A client with a token function asks it for a new token
   * and comes back if `authenticate` still lets it in. On this node only.
   */
  disconnect(key: string): void
  /**
   * Deletes a document, or a namespace, everywhere it is kept, for an actor
   * when given. Its id is never used again.
   */
  delete(namespace: string, id?: string, actor?: Actor): Promise<void>
  /** Closes every connection, stores what is waiting, and closes the storage */
  close(): Promise<void>
  /** What this node is doing now, for an operator: cheap, and asks nothing of the store */
  stats(): ServerStats
  /**
   * Whether the node answers (`live`, always while it runs) and takes documents
   * (`ready`): not closing, and with more than one node, in touch with its store.
   * `listen` serves them as `/livez` and `/readyz`, 200 or 503; with `attach`, serve them yourself.
   */
  health(): {
    /** Whether the node answers */
    live: boolean
    /** Whether it takes documents */
    ready: boolean
  }
}
