// The client's public types: what an app holds and is told
import type * as Y from '@y/y'
import type { Awareness } from '@y/protocols/awareness'
import type {
  ActorClaim, CreateResult, Capabilities, DocumentRecord, Layer, Person, PresenceEntry, Principal,
  ReasonCode, VersionInfo, Welcome
} from './protocol'
import type { Comments } from './commentsHandle'
import type { HandedBack, LocalStore } from './local'
import type { ChangesOf, Unreviewed } from './attributions'

/**
 * `unauthenticated`: the token was refused once the client had been welcomed,
 * e.g. it ran out while the device slept. The client asks its token function
 * for a new one and tries again, slowly, keeping its documents and changes.
 */
export type Status = 'connecting' | 'connected' | 'disconnected' | 'unauthenticated' | 'closed'

/**
 * Where a document's work is: everything stored; on its way to the server;
 * kept here while there is no connection, or until the person signs in
 * again; or waiting to be asked for again, the server having been unable to
 * take it just now. Nothing written is let go in any of them.
 */
export type Saving = 'saved' | 'sending' | 'kept-here' | 'offline' | 'signed-out' | 'retrying'

export type { Welcome }

/** What a token function is told */
export interface TokenContext {
  /** The last token was refused: a cached one will not do */
  refused: boolean
}

/** A token, or a function the client asks for one each time it connects */
export type Token = string | ((context: TokenContext) => string | Promise<string>)

/** What `createClient` is given */
export interface ClientOptions {
  /** The server's WebSocket address, e.g. `wss://example.com/collab` */
  url: string
  /**
   * Prefer a function: a fixed string that runs out cannot be renewed, and the
   * client then closes, handing unsent changes back as `rejected`
   */
  token: Token
  /** A WebSocket implementation; the global one by default */
  WebSocket?: typeof WebSocket
  /** Milliseconds a released document stays open, in case it is opened again. Default: 2000. */
  grace?: number
  /**
   * Copies kept on the device, e.g. `indexedDb()`: work written here survives a
   * reload and a browser restart, and a document kept opens at once, offline
   * too. Nothing is kept without it.
   */
  local?: LocalStore
  /**
   * Whom the client is for, `kind:id` (`person:alice`): known before the
   * server says, so copies kept for them open offline. A token for someone
   * else is refused as `principal-changed`. Without, the client is for whoever
   * the first WELCOME names.
   */
  person?: string
}

/** A refusal, with its reason code */
export class QuorumError extends Error {
  /** Why, as a code to act on; the message says it in words */
  readonly code: ReasonCode

  constructor(code: ReasonCode, reason: string) {
    super(reason)
    this.name = 'QuorumError'
    this.code = code
  }
}

/** Something the server refused or closed, and why */
export interface Refusal {
  /** Why, as a code to act on */
  code: ReasonCode
  /** Why, in words, for logs rather than people */
  reason: string
}

/** Changes the server refused, or would no longer accept, handed to the app */
export interface Rejection extends Refusal {
  /** The layer refused; absent for a record */
  layer?: Layer
  /** The refused update and every unacknowledged update of its layer after it, in order */
  updates: Uint8Array[]
  /**
   * Changes of other layers thrown away with it, never stored: the
   * suggestions when the content is rebuilt, every layer when the document
   * was replaced on the server
   */
  dropped?: Partial<Record<Layer, Uint8Array[]>>
  /**
   * Each rebuilt layer as it was, refused changes and all: a copy that
   * nothing changes, to read what was refused from
   */
  previous?: Partial<Record<Layer, Y.Doc>>
  /** When what was refused is a record rather than a change */
  record?: {
    /** The record's kind */
    kind: string
    /** What it said */
    data: unknown
  }
}

/** What a client tells, with `client.on` */
export interface ClientEvents {
  /** The connection's status changed */
  status: Status
  /** The server refused or closed the connection */
  refused: Refusal
  /** Keeping a copy on the device failed: what is affected is no longer `kept-here` */
  'local-error': Error
}

/** What a document handle tells, with `handle.on` */
export interface DocumentEvents {
  /** What the person may do changed, e.g. the document was made read-only */
  capabilities: Capabilities
  /** The records just appended */
  records: DocumentRecord[]
  /** A message the host sent to the document's clients, as it sent it */
  message: unknown
  /** The server refused changes or a record; the layer is rebuilt from its state */
  rejected: Rejection
  /**
   * A change was stored, and then undone by the server where the policy does
   * not allow it, a document made read-only while offline say: nothing to
   * rebuild, the undoing arrives as any change does. `updates` is the change
   * as it was made, kept in the history too. `suggested` when the server made
   * what it undid the writer's suggestion, in a type with suggestions and for
   * a writer who may suggest: then there is nothing for the app to offer again.
   */
  reverted: {
    /** Why, as a code */
    code: ReasonCode
    /** Why, in words */
    reason: string
    /** The fields undone, as path segments */
    paths: string[][]
    /** The change as it was made */
    updates: Uint8Array[]
    /** What was undone is the writer's suggestion now */
    suggested?: boolean
  }
  /**
   * A layer was replaced after a refusal: for the content, bind to `handle.doc`
   * and `handle.awareness` again; for the fork, to `handle.suggestionsDoc`
   * through a new `suggestionsRenderer`, the old one destroyed; for the
   * comments, `handle.comments` follows by itself. The awareness is replaced
   * only with the content.
   */
  rebuilt: {
    /** The layer's new Y.Doc */
    doc: Y.Doc
    /** Which layer was rebuilt */
    layer: Layer
    /** What was written into the old Y.Doc while it was rebuilt: never sent */
    typed: Uint8Array[]
  }
  /**
   * Every local change and record is stored; `log` is the position of the
   * last one, when known
   */
  saved: {
    /** The log position of the last change or record stored, when known */
    log?: number
  }
  /** A change or record was made that is not stored yet, where all was before */
  unsaved: Record<string, never>
  /** `synced` changed: true when in step with the server, false when not */
  synced: boolean
  /** `saving` changed: where the document's work is now */
  saving: Saving
  /** For a type with history: who wrote what in a change just stored */
  attributions: {
    /** The layer changed */
    layer: Layer
    /** Who wrote what in the change */
    attributions: Y.ContentMap
  }
  /** For a type with history: versions just made */
  versions: VersionInfo[]
  /** Names for keys just added to `people`, or changed */
  people: Record<string, Person>
  /** The server closed the document, or the client was closed for good */
  closed: Refusal
}

/** What a watch handle tells, with `watch.on` */
export interface WatchEvents {
  /** The watched fields changed: their values now, keyed by path */
  change: Record<string, unknown>
  /** The server stopped the watch */
  closed: Refusal
}

/** How a document is opened */
export interface OpenOptions extends WaitOptions {
  /**
   * Made first when there is no such document, as `create` with `ifAbsent`
   * makes it: one round trip to make it and start editing. A refusal closes
   * the opening with its code, `conflict` for a document of another type.
   */
  create?: {
    /** The type to make it as */
    type: string
    /** Its first content, as JSON; the type's defaults for what is left out */
    initial?: Record<string, unknown>
  }
}

/** How long to wait for an answer that may never come, offline or with the server down */
export interface WaitOptions {
  /** Gives up when aborted, rejecting with the signal's reason */
  signal?: AbortSignal
  /** Milliseconds before giving up, rejecting with `unavailable` */
  timeout?: number
  /**
   * `reject`: rejects with `unavailable` at once when the connection is down,
   * rather than wait for it to come back. A client still making its first
   * connection waits. Default: `wait`.
   */
  offline?: 'wait' | 'reject'
}

/** A connection to a y-quorum server, from `createClient` */
export interface Client {
  /** Resolves at the first WELCOME, rejects when the connection is refused */
  readonly ready: Promise<Welcome>
  /** Who the server takes the client to be, once welcomed */
  readonly principal: Principal | undefined
  /** The connection's status now; the `status` event says when it changes */
  readonly status: Status
  /** Listens to an event; returns a function that stops listening, as `off` does */
  on<K extends keyof ClientEvents>(event: K, fn: (arg: ClientEvents[K]) => void): () => void
  /** Stops listening to an event */
  off<K extends keyof ClientEvents>(event: K, fn: (arg: ClientEvents[K]) => void): void
  /**
   * Opens a document to read and edit. Opening one already open gives another
   * handle on the same opening; each is released on its own.
   */
  open(namespace: string, id: string, options?: OpenOptions): Promise<DocumentHandle>
  /**
   * Watches fields of a document, by dot path (`meta.slug`) or by segments
   * where a list key holds a dot (`['images', '#a.jpg', 'caption']`). The
   * value is keyed by the path, segments joined with dots.
   */
  watch(namespace: string, id: string, paths: Array<string | string[]>, options?: WaitOptions): Promise<WatchHandle>
  /**
   * Follows who has which documents open in a namespace: the listener gets the
   * whole list each time it changes. Returns a function that stops following.
   */
  presence(namespace: string, listener: (entries: PresenceEntry[]) => void): () => void
  /** Calls a function the host gave the server; `T` is what it answers, as the host says */
  rpc<T = unknown>(name: string, args?: unknown, options?: WaitOptions): Promise<T>
  /**
   * Creates a document, judged as this client's person: within their
   * namespaces, with the roles `authorize` gives them, where the type's policy
   * lets them write it. Answers rather than throws, as `server.create` does;
   * rejects only when the server could not be asked. With `ifAbsent`, a
   * document of the type already there is an answer, so asking again is safe.
   */
  create(
    namespace: string,
    id: string,
    type: string,
    initial?: Record<string, unknown>,
    options?: WaitOptions & { ifAbsent?: boolean }
  ): Promise<CreateResult>
  /**
   * A fresh token for this connection, for the same principal. A function
   * replaces the one the client asks; a string is used now, and a token
   * function given before is still asked on reconnecting.
   */
  setToken(token: Token): void
  /** Whether any document, a released one still storing included, has changes not stored yet */
  readonly hasUnsavedChanges: boolean
  /** The documents with changes not stored yet, released ones still storing included */
  unsaved(): Array<{
    /** The document's namespace */
    namespace: string
    /** The document's id */
    id: string
  }>
  /**
   * Closes the client for good. With `flush`, first waits until every
   * document's changes are stored, refused or closed, at most `timeout`
   * milliseconds when given; what is still not stored then is handed back as
   * `rejected`, as without.
   */
  close(options?: { flush?: boolean, timeout?: number }): Promise<void>
  /**
   * Deletes everything kept on this device for the client's person: for
   * signing out. Their copies, unsent work and what was handed back go.
   */
  forget(): Promise<void>
  /**
   * What the person wrote that the server could not take, kept on the device
   * until let go: a refusal, or a document deleted, replaced or no longer
   * theirs. Only their own writes, readable in `written`, never the document.
   */
  handedBack(): Promise<HandedBack[]>
  /** Lets go of work handed back, once the person has dealt with it */
  letGo(work: HandedBack): Promise<void>
}

/**
 * An open document, from `client.open`. Release it when done: the document
 * closes once every handle on it is released and the grace period is over.
 */
export interface DocumentHandle {
  /** The document's namespace */
  readonly namespace: string
  /** The document's id */
  readonly id: string
  /** The document's type, by name */
  readonly type: string
  /** Which life of the id this is: changes when the document is replaced */
  readonly incarnation: string
  /** The content's Y.Doc */
  readonly doc: Y.Doc
  /**
   * The document's tree: plain fields are attributes, text fields are nodes an
   * editor binds to. Replaced with `doc` after `rebuilt`.
   */
  readonly content: Y.Node
  /** The comments' Y.Doc, beside the content; `comments` reads and writes it */
  readonly commentsDoc: Y.Doc
  /**
   * For a type with suggestions: the fork of the content they are made in.
   * The content flows into it; what is suggested stays there until accepted.
   */
  readonly suggestionsDoc: Y.Doc
  /**
   * For a type with suggestions: the difference between the content and its
   * fork, to show suggestions and accept or reject them. Bind an editor to the
   * fork's field through it; with `suggesting`, the default, what is typed is
   * suggested, else it goes into the content. With `origins`, only the fork's
   * transactions of those origins, such as the bound editor's, go into the
   * content when not suggesting; by default every local one does, whichever
   * editor made it. Destroy it when done with it: the handle keeps it current
   * until then. When the content or the fork is rebuilt, the client destroys
   * it: make a new one after `rebuilt`.
   */
  suggestionsRenderer(options?: { suggesting?: boolean, origins?: object[] }): Y.DiffRenderer
  /** Presence in the document, cursors included: give it to `Textbit.Root` */
  readonly awareness: Awareness
  /** What the person may do; the `capabilities` event says when it changes */
  readonly capabilities: Capabilities
  /** The document's records so far, oldest first */
  readonly records: DocumentRecord[]
  /** For a type with history: who wrote what in a layer, as Y.js 14 keeps it */
  attributions(layer?: Layer): Y.ContentMap
  /**
   * Names for the keys the document's records, versions, comments and
   * attributions use, e.g. `person:alice`. Someone erased from the server's
   * register has no entry: show the key, or nothing.
   */
  readonly people: Readonly<Record<string, Person>>
  /**
   * A renderer showing who wrote what in the content, kept current: give it
   * to `Textbit.Root` as `renderer`. Text carries `_by` and `_at`, and with
   * `withDeleted` deleted text shows too. Destroy it when done with it.
   */
  attributionsRenderer(options?: { withDeleted?: boolean }): Y.AttributionsRenderer
  /** For a type with history: the versions of the content, oldest first */
  readonly versions: readonly VersionInfo[]
  /** The latest log position this client knows the document at: how far back there is to go */
  readonly log: number
  /**
   * A version's content, by its id, or the content at a log position, as a
   * Y.Doc of its own: to show it, never to edit
   */
  version(at: string | number): Promise<Y.Doc>
  /**
   * The difference between a version, or a log position, and a later one, or
   * the content as it is now: show `content`'s fields through `renderer`, read
   * only. Who changed what comes from the attributions. Both sides are copies,
   * so it holds still.
   */
  compare(from: string | number, to?: string | number): Promise<{
    /** The later side, a copy */
    doc: Y.Doc
    /** The later side's tree, to bind a read-only editor to */
    content: Y.Node
    /** Shows the difference from the earlier side */
    renderer: Y.DiffRenderer
  }>
  /** Restores a version as a new change, after a version of the content as it was; resolves with its log position */
  restore(id: string): Promise<number>
  /**
   * Marks what agents wrote as reviewed by this person, one run's or all of
   * it as it is now: kept in the history as their act. Resolves with what is
   * still unreviewed.
   */
  review(run?: string): Promise<Unreviewed[]>
  /** What agents wrote that is still in the text and no person has reviewed */
  unreviewed(): Promise<Unreviewed[]>
  /**
   * For a type with history and suggestions: suggests taking back what a run,
   * an actor or a stretch of time changed, as its inverse in the fork, for a
   * person to accept or reject. Nothing in the text changes until someone
   * accepts. Returns whether the fork changed: false when there was nothing
   * to take back, or it is suggested taken back already.
   */
  suggestRevert(which: ChangesOf): boolean
  /** Whether there are changes or records the server has not stored yet */
  readonly hasUnsavedChanges: boolean
  /**
   * Whether the document is in step with the server: connected, the server's
   * state here, and everything written here stored. False offline, while
   * opening or rebuilding, and while a change waits; true again once caught
   * up after each of them. The `synced` event says when it changes.
   */
  readonly synced: boolean
  /**
   * Where the work written here is, for telling the person: `saved`,
   * `sending`, `kept-here`, `offline`, `signed-out` or `retrying`. The `saving`
   * event says when it changes.
   */
  readonly saving: Saving
  /**
   * Between `rejected` and `rebuilt`: `doc` is still the old Y.Doc, shown as it
   * was, and what is written into it is not sent. An editor may go read-only.
   */
  readonly rebuilding: boolean
  /**
   * Resolves once everything this client changed or recorded so far is
   * stored, with the log position, when known; at once when nothing waits.
   * Rejects when the server refuses some of it or the document closes. Not a
   * version: `save` makes one.
   */
  flush(): Promise<number | undefined>
  /**
   * The layers the document's type has beside the content, `comments` and
   * `suggestions`. `commentsDoc` and `suggestionsDoc` are there for every type,
   * empty for one without them, and the server refuses what is written there.
   */
  readonly layers: Layer[]
  /** The comment threads beside the content; throws for a type without comments */
  readonly comments: Comments
  /** An origin whose transactions are sent in frames of their own, carrying the claim */
  claimOrigin(claim: ActorClaim): object
  /**
   * Appends a record. With `ifSeq`, only while the document is at that log
   * position, so it names the content it concerns: flush, then give
   * `handle.log`; a document that moved on meanwhile refuses it with
   * `conflict`, as `rejected`. With `claim`, as an agent.
   */
  appendRecord(kind: string, data: unknown, options?: RecordOptions): void
  /**
   * Tells others what the person is doing in the document, for presence:
   * reading or editing, and whether the page is visible (default true).
   * Each handle has its own: the document is editing while any handle is,
   * and visible while any is.
   */
  setMode(mode: 'reading' | 'editing', visible?: boolean): void
  /**
   * Makes a version holding everything this client has; resolves with its
   * log position. For "stored", without a version, `flush`.
   */
  save(label?: string): Promise<number>
  /** Listens to an event; returns a function that stops listening, as `off` does */
  on<K extends keyof DocumentEvents>(event: K, fn: (arg: DocumentEvents[K]) => void): () => void
  /** Stops listening to an event */
  off<K extends keyof DocumentEvents>(event: K, fn: (arg: DocumentEvents[K]) => void): void
  /**
   * Lets go of this handle. Changes not yet stored are still sent; the
   * document closes once no handle holds it and the grace period is over.
   */
  release(): void
}

/** Some fields of a document, kept current, from `client.watch` */
export interface WatchHandle {
  /** The watched fields' values, keyed by path */
  readonly value: Record<string, unknown>
  /** Listens to an event; returns a function that stops listening, as `off` does */
  on<K extends keyof WatchEvents>(event: K, fn: (arg: WatchEvents[K]) => void): () => void
  /** Stops listening to an event */
  off<K extends keyof WatchEvents>(event: K, fn: (arg: WatchEvents[K]) => void): void
  /** Stops watching */
  release(): void
}

/** How a record is appended */
export interface RecordOptions {
  /** As an agent acting for the connection's principal */
  claim?: ActorClaim
  /** Only while the document is at this log position */
  ifSeq?: number
}

