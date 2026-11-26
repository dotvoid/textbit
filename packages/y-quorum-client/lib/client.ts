// The y-quorum client: one WebSocket per tab carrying any number of documents.
//
// Each document is held once, as one Y.Doc, however many views open it: views
// get handles that share it, and the document is closed a short while after
// the last handle is released, so a list that re-renders does not reopen it.
// A connection that drops is reopened, and every document with it; what the
// server is missing is worked out again from state vectors, so nothing is
// queued for resending. A document is a Y.Doc per layer: the content, and its
// comments beside it, each sent and rebuilt on its own.
import * as Y from '@y/y'
import {
  Awareness,
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
  removeAwarenessStates
} from '@y/protocols/awareness'
import {
  PROTOCOL_VERSION,
  CloseCode,
  ToClient,
  ToServer,
  decodeFrame,
  encodeFrame,
  isFrame,
  type ActorClaim,
  type Capabilities,
  type DocumentRecord,
  type Frame,
  type Headers,
  type Layer,
  type Limits,
  type Person,
  type VersionInfo,
  type PresenceEntry,
  type Principal,
  type ReasonCode
} from './protocol'
import { CommentsOfHandle, type Comments } from './commentsHandle'
import { writtenIn, type HandedBack, type HandedBackWhy, type LocalStore, type PersonStore, type Unsent } from './local'
import { LiveAttributionsRenderer, contentOf, type ChangesOf, type Unreviewed } from './attributions'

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
export type Welcome = Headers[typeof ToClient.WELCOME]

/** What a token function is told */
export interface TokenContext {
  /** The last token was refused: a cached one will not do */
  refused: boolean
}

/** A token, or a function the client asks for one each time it connects */
export type Token = string | ((context: TokenContext) => string | Promise<string>)

export interface ClientOptions {
  url: string
  /**
   * Prefer a function: a fixed string that runs out cannot be renewed, and the
   * client then closes, handing unsent changes back as `rejected`
   */
  token: Token
  /** A WebSocket implementation; the global one by default */
  WebSocket?: typeof WebSocket
  /** Milliseconds a released document stays open, in case it is opened again */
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
  readonly code: ReasonCode

  constructor(code: ReasonCode, reason: string) {
    super(reason)
    this.name = 'QuorumError'
    this.code = code
  }
}

export interface Refusal {
  code: ReasonCode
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
  record?: { kind: string, data: unknown }
}

export interface ClientEvents {
  status: Status
  refused: Refusal
  /** Keeping a copy on the device failed: what is affected is no longer `kept-here` */
  'local-error': Error
}

export interface DocumentEvents {
  capabilities: Capabilities
  /** The records just appended */
  records: DocumentRecord[]
  message: unknown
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
    code: ReasonCode, reason: string, paths: string[][], updates: Uint8Array[], suggested?: boolean
  }
  /**
   * A layer was replaced after a refusal: for the content, bind to `handle.doc`
   * and `handle.awareness` again; for the fork, to `handle.suggestionsDoc`
   * through a new `suggestionsRenderer`, the old one destroyed; for the
   * comments, `handle.comments` follows by itself. The awareness is replaced
   * only with the content.
   */
  rebuilt: {
    doc: Y.Doc
    layer: Layer
    /** What was written into the old Y.Doc while it was rebuilt: never sent */
    typed: Uint8Array[]
  }
  /**
   * Every local change and record is stored; `log` is the position of the
   * last one, when known
   */
  saved: { log?: number }
  /** A change or record was made that is not stored yet, where all was before */
  unsaved: Record<string, never>
  /** `synced` changed: true when in step with the server, false when not */
  synced: boolean
  /** `saving` changed: where the document's work is now */
  saving: Saving
  /** For a type with history: who wrote what in a change just stored */
  attributions: { layer: Layer, attributions: Y.ContentMap }
  /** For a type with history: versions just made */
  versions: VersionInfo[]
  /** Names for keys just added to `people`, or changed */
  people: Record<string, Person>
  /** The server closed the document, or the client was closed for good */
  closed: Refusal
}

export interface WatchEvents {
  change: Record<string, unknown>
  closed: Refusal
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

export interface Client {
  /** Resolves at the first WELCOME, rejects when the connection is refused */
  readonly ready: Promise<Welcome>
  readonly principal: Principal | undefined
  readonly status: Status
  /** Listens to an event; returns a function that stops listening, as `off` does */
  on<K extends keyof ClientEvents>(event: K, fn: (arg: ClientEvents[K]) => void): () => void
  off<K extends keyof ClientEvents>(event: K, fn: (arg: ClientEvents[K]) => void): void
  open(namespace: string, id: string, options?: WaitOptions): Promise<DocumentHandle>
  /**
   * Watches fields of a document, by dot path (`meta.slug`) or by segments
   * where a list key holds a dot (`['images', '#a.jpg', 'caption']`). The
   * value is keyed by the path, segments joined with dots.
   */
  watch(namespace: string, id: string, paths: Array<string | string[]>, options?: WaitOptions): Promise<WatchHandle>
  presence(namespace: string, listener: (entries: PresenceEntry[]) => void): () => void
  /** Calls a function the host gave the server; `T` is what it answers, as the host says */
  rpc<T = unknown>(name: string, args?: unknown, options?: WaitOptions): Promise<T>
  /**
   * A fresh token for this connection, for the same principal. A function
   * replaces the one the client asks; a string is used now, and a token
   * function given before is still asked on reconnecting.
   */
  setToken(token: Token): void
  /** Whether any document, a released one still storing included, has changes not stored yet */
  readonly hasUnsavedChanges: boolean
  /** The documents with changes not stored yet, released ones still storing included */
  unsaved(): Array<{ namespace: string, id: string }>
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

export interface DocumentHandle {
  readonly namespace: string
  readonly id: string
  readonly type: string
  readonly incarnation: string
  /** The content's Y.Doc */
  readonly doc: Y.Doc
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
  readonly awareness: Awareness
  readonly capabilities: Capabilities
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
  compare(from: string | number, to?: string | number): Promise<{ doc: Y.Doc, content: Y.Node, renderer: Y.DiffRenderer }>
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
   * `sending`, `offline`, `signed-out` or `retrying`. The `saving` event says
   * when it changes.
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
  setMode(mode: 'reading' | 'editing', visible?: boolean): void
  /**
   * Makes a version holding everything this client has; resolves with its
   * log position. For "stored", without a version, `flush`.
   */
  save(label?: string): Promise<number>
  /** Listens to an event; returns a function that stops listening, as `off` does */
  on<K extends keyof DocumentEvents>(event: K, fn: (arg: DocumentEvents[K]) => void): () => void
  off<K extends keyof DocumentEvents>(event: K, fn: (arg: DocumentEvents[K]) => void): void
  release(): void
}

export interface WatchHandle {
  readonly value: Record<string, unknown>
  /** Listens to an event; returns a function that stops listening, as `off` does */
  on<K extends keyof WatchEvents>(event: K, fn: (arg: WatchEvents[K]) => void): () => void
  off<K extends keyof WatchEvents>(event: K, fn: (arg: WatchEvents[K]) => void): void
  release(): void
}

export function createClient(options: ClientOptions): Client {
  return new QuorumClient(options)
}

const PING_INTERVAL = 25_000
const SILENCE_TIMEOUT = 60_000
const BACKOFF_START = 200
const BACKOFF_CAP = 10_000
// A refused token: slower, as a new one may take a person signing in again
const REFUSED_START = 2_000
const REFUSED_CAP = 60_000
const SOCKET_OPEN = 1

type Fn<A> = (arg: A) => void

class Emitter<E extends object> {
  private listeners = new Map<keyof E, Set<Fn<never>>>()

  on<K extends keyof E>(event: K, fn: Fn<E[K]>): () => void {
    let set = this.listeners.get(event)
    if (!set) {
      set = new Set()
      this.listeners.set(event, set)
    }
    set.add(fn)
    return () => this.off(event, fn)
  }

  off<K extends keyof E>(event: K, fn: Fn<E[K]>): void {
    this.listeners.get(event)?.delete(fn)
  }

  emit<K extends keyof E>(event: K, arg: E[K]): void {
    for (const fn of [...this.listeners.get(event) ?? []]) {
      try {
        (fn as Fn<E[K]>)(arg)
      } catch (error) {
        // An app's listener failing must not leave a document half updated
        queueMicrotask(() => {
          throw error
        })
      }
    }
  }
}

interface LocalUpdate {
  layer: Layer
  update: Uint8Array
  claim?: ActorClaim
  /** Set once sent in the current opening */
  seq?: number
}

/** The frame size a server takes when it has not said: the server's own default */
const DEFAULT_FRAME = 16 * 1024 * 1024
/** Offline typing is merged into updates up to this size, and starts another past it */
const MERGE_LIMIT = 1024 * 1024

/**
 * An update in parts of at most about `most` bytes, each a stretch of what
 * it inserts in clock order, the deletions with the last: applied in order,
 * they are the whole. One part when it is small enough.
 */
export function splitUpdate(update: Uint8Array, most: number): Uint8Array[] {
  if (update.length <= most) {
    return [update]
  }
  const { inserts, deletes } = Y.createContentIdsFromUpdate(update)
  const ranges: Array<{ client: number, clock: number, len: number }> = []
  inserts.forEach((range: { clock: number, len: number }, client: number) => {
    ranges.push({ client, clock: range.clock, len: range.len })
  })
  const total = ranges.reduce((sum, range) => sum + range.len, 0)
  const count = Math.ceil(update.length / (most * 0.8))
  const each = Math.max(1, Math.ceil(total / count))
  const sets: Y.IdSet[] = []
  let current = Y.createIdSet()
  let filled = 0
  for (const range of ranges) {
    let { clock, len } = range
    while (len > 0) {
      const take = Math.min(len, each - filled)
      current.add(range.client, clock, take)
      clock += take
      len -= take
      filled += take
      if (filled >= each) {
        sets.push(current)
        current = Y.createIdSet()
        filled = 0
      }
    }
  }
  sets.push(current)
  return sets.map((set, i) => Y.intersectUpdateWithContentIds(
    update, Y.createContentIds(set, i === sets.length - 1 ? deletes : Y.createIdSet())
  ))
}

// Whether a document has changes or records the server has not stored yet
function waiting(state: { local: unknown[], pendingRecords: unknown[] }): boolean {
  return state.local.length > 0 || state.pendingRecords.length > 0
}

// Local updates in order, those next to each other of one layer and claim together
function runsOf(local: LocalUpdate[]) {
  const runs: Array<{ layer: Layer, claim?: ActorClaim, updates: Uint8Array[] }> = []
  for (const { layer, claim, update } of local) {
    const last = runs.at(-1)
    if (last && last.layer === layer && last.claim === claim) {
      last.updates.push(update)
    } else {
      runs.push({ layer, claim, updates: [update] })
    }
  }
  return runs
}

/** How a record is appended */
export interface RecordOptions {
  /** As an agent acting for the connection's principal */
  claim?: ActorClaim
  /** Only while the document is at this log position */
  ifSeq?: number
}

interface PendingRecord {
  kind: string
  data: unknown
  claim?: ActorClaim
  ifSeq?: number
  seq?: number
  /** The same each time it is sent, so the server stores it once */
  id?: string
}

interface Waiter<T> {
  resolve: (value: T) => void
  reject: (error: Error) => void
}

type Phase = 'idle' | 'opening' | 'open' | 'closed'

interface Opening {
  key: string
  namespace: string
  id: string
  ref: number
  phase: Phase
  /** Counted against the connection's limit */
  counted: boolean
  everOpened: boolean
  graceTimer?: ReturnType<typeof setTimeout>
  /** Opening again after the server said it could not now */
  retryTimer?: ReturnType<typeof setTimeout>
  retries?: number
}

interface DocState extends Opening {
  kind: 'doc'
  doc: Y.Doc
  content: Y.Node
  commentsDoc: Y.Doc
  suggestionsDoc: Y.Doc
  /** Whether the document's type has suggestions, so its fork is kept */
  forked: boolean
  /** The layers the type has beside the content, as the server said at opening */
  layers: Layer[]
  awareness: Awareness
  /** Stops sending the layers' changes and the presence; the awareness lives on */
  detach: () => void
  type: string
  incarnation: string
  capabilities: Capabilities
  records: DocumentRecord[]
  attributions: Map<Layer, Y.ContentMap>
  people: Record<string, Person>
  versions: VersionInfo[]
  /** The latest log position known */
  log: number
  /** Renderers handed out, to keep current */
  renderers: Set<LiveAttributionsRenderer>
  diffRenderers: Set<Y.DiffRenderer>
  seq: number
  /** Local changes not yet acknowledged */
  local: LocalUpdate[]
  pendingRecords: PendingRecord[]
  /** Whether this Y.Doc has ever made a change of its own */
  changed: boolean
  /** Layers rebuilt and not yet open again, to announce once they are */
  rebuilt: Layer[]
  /** The new Y.Docs of layers being rebuilt, until the server's state is in them */
  aside?: Aside
  /** What was written into rebuilt layers' old Y.Docs, to hand over with `rebuilt` */
  typed: Partial<Record<Layer, Uint8Array[]>>
  closeWhenSaved: boolean
  /** Whether changes or records were waiting to be stored when last looked */
  unsaved: boolean
  /** Whether it was in step with the server when last looked */
  synced: boolean
  /** Where its work was when last looked */
  saving: Saving
  /** Reading what is kept on the device, before the first OPEN */
  restoring?: Promise<void>
  /** The kept rows of unsent work this client wrote or took over, in order; a record's by its id */
  unsentKeys: Array<{ key: number, record?: string }>
  /** Writes to the device under way */
  writing: number
  /** This client's ids with work not yet stored by the server, each from the clock it begins at */
  writers: Map<number, number>
  /** Writers whose work is stored now, to clear from the copy when next kept */
  storedWriters: Set<number>
  /** Changes made here, counted, and how many of them the copy has */
  changes: number
  keptChanges: number
  /** Writes to the device, one after another */
  writes: Promise<void>
  /** Keeping the copy a while after the last change */
  keepTimer?: ReturnType<typeof setTimeout>
  /** The timer is the short one, for the person's own change */
  keepingSoon?: boolean
  /** Let go of: nothing more of it is kept */
  forgotten?: boolean
  /** The server refused what the copy holds: the next one kept replaces it */
  replaceCopy?: boolean
  /** Who waits for everything to be stored */
  flushes: Array<Waiter<number | undefined>>
  mode?: { mode: 'reading' | 'editing', visible: boolean }
  claims: WeakMap<object, ActorClaim>
  handles: Set<Handle>
  waiters: Waiter<void>[]
}

interface Aside {
  doc?: Y.Doc
  commentsDoc?: Y.Doc
  suggestionsDoc?: Y.Doc
  /** Stops collecting what is written into the old Y.Docs */
  stop: () => void
}

interface LayerDocs {
  doc: Y.Doc
  commentsDoc: Y.Doc
  suggestionsDoc: Y.Doc
}

// The Y.Docs a document is sent from and opened with: those being rebuilt aside, when they are
function docsOf(state: DocState): LayerDocs {
  return {
    doc: state.aside?.doc ?? state.doc,
    commentsDoc: state.aside?.commentsDoc ?? state.commentsDoc,
    suggestionsDoc: state.aside?.suggestionsDoc ?? state.suggestionsDoc
  }
}

interface WatchState extends Opening {
  kind: 'watch'
  paths: Array<string | string[]>
  value: Record<string, unknown>
  handles: Set<Watch>
  waiters: Waiter<void>[]
}

interface Call {
  resolve: (value: unknown, payload: Uint8Array) => void
  reject: (error: Error) => void
  send: () => void
  sent: boolean
  /** The document it is about, when it is about one: ended with it */
  state?: DocState
}

class QuorumClient implements Client {
  readonly ready: Promise<Welcome>
  principal: Principal | undefined
  status: Status = 'connecting'

  /** The origin of everything that came from the server, so it is not sent back */
  private readonly remote = {}
  private readonly events = new Emitter<ClientEvents>()
  private readonly options: ClientOptions
  private readonly grace: number
  private token: Token
  private ws: WebSocket | undefined
  private welcomed = false
  /** Whom the client is for, `kind:id`, from its first WELCOME on */
  private pinned: string | undefined
  /** Where the person's copies are kept, once known */
  private kept: Promise<PersonStore | undefined> | undefined
  /** The last token was refused */
  private refused = false
  private limits: Limits | undefined
  private attempts = 0
  private stopWaking: () => void = () => undefined
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private pingTimer: ReturnType<typeof setInterval> | undefined
  private lastReceived = 0
  private nextRef = 1
  private nextCall = 1
  private readonly docs = new Map<string, DocState>()
  private readonly watches = new Map<string, WatchState>()
  private readonly refs = new Map<number, DocState | WatchState>()
  private readonly presences = new Map<string, Set<Fn<PresenceEntry[]>>>()
  private readonly calls = new Map<number, Call>()
  private settleReady: Waiter<Welcome> | undefined

  constructor(options: ClientOptions) {
    this.options = options
    this.grace = options.grace ?? 2000
    this.token = options.token
    this.ready = new Promise<Welcome>((resolve, reject) => {
      this.settleReady = { resolve, reject }
    })
    // Whoever awaits `ready` sees a refusal; nobody awaiting it is not an error
    this.ready.catch(() => undefined)
    if (options.person !== undefined) {
      this.pinned = options.person
      this.kept = this.keptFor(options.person)
    }
    this.listenForWaking()
    this.connect()
  }

  // Back online, or the page shown again after the laptop slept: connect now
  // rather than when the backoff says, and look at a connection that may have
  // died meanwhile. Only where there is a window and a document to tell.
  private listenForWaking(): void {
    const win = globalThis as unknown as Partial<Pick<Window, 'addEventListener' | 'removeEventListener'>>
    const doc = (globalThis as { document?: Document }).document
    if (!win.addEventListener || !doc) {
      return
    }
    const online = () => this.wake()
    const visible = () => {
      if (doc.visibilityState === 'visible') {
        this.wake()
      }
    }
    // Leaving the page: what is open is kept on the device now, not in a while
    const hide = () => {
      for (const state of this.docs.values()) {
        this.keepNow(state)
      }
    }
    win.addEventListener('online', online)
    win.addEventListener('pagehide', hide)
    doc.addEventListener('visibilitychange', visible)
    this.stopWaking = () => {
      win.removeEventListener?.('online', online)
      win.removeEventListener?.('pagehide', hide)
      doc.removeEventListener('visibilitychange', visible)
    }
  }

  private wake(): void {
    if (this.status === 'disconnected' || (this.status === 'unauthenticated' && typeof this.token === 'function')) {
      clearTimeout(this.reconnectTimer)
      this.attempts = 0
      this.connect()
    } else if (this.ws) {
      this.keepAlive(this.ws)
    }
  }

  on<K extends keyof ClientEvents>(event: K, fn: Fn<ClientEvents[K]>): () => void {
    return this.events.on(event, fn)
  }

  off<K extends keyof ClientEvents>(event: K, fn: Fn<ClientEvents[K]>): void {
    this.events.off(event, fn)
  }

  open(namespace: string, id: string, options: WaitOptions = {}): Promise<DocumentHandle> {
    if (this.status === 'closed') {
      return Promise.reject(new QuorumError('unavailable', 'y-quorum: the client is closed'))
    }
    const key = keyOf(namespace, id)
    const existing = this.docs.get(key)
    const state = existing ?? this.createDoc(key, namespace, id)
    this.keep(state)
    const handle = new Handle(this, state)
    state.handles.add(handle)
    const opened = new Promise<DocumentHandle>((resolve, reject) => {
      if (state.everOpened) {
        resolve(handle)
      } else {
        state.waiters.push({ resolve: () => resolve(handle), reject })
      }
    })
    if (!existing) {
      this.docs.set(key, state)
      if (this.kept) {
        // What is kept goes in first, so the OPEN brings it and the handle has it at once
        state.restoring = this.restoreKept(state).finally(() => {
          state.restoring = undefined
          if (state.phase === 'idle') {
            this.sendOpen(state)
          }
        })
      } else {
        this.sendOpen(state)
      }
    }
    return this.bounded(opened, options, () => handle.release())
  }

  watch(namespace: string, id: string, paths: Array<string | string[]>, options: WaitOptions = {}): Promise<WatchHandle> {
    if (this.status === 'closed') {
      return Promise.reject(new QuorumError('unavailable', 'y-quorum: the client is closed'))
    }
    const key = `${keyOf(namespace, id)}\u0000${JSON.stringify(paths)}`
    const existing = this.watches.get(key)
    const state: WatchState = existing ?? {
      kind: 'watch',
      key,
      namespace,
      id,
      paths: paths.map((path) => (typeof path === 'string' ? path : [...path])),
      ref: 0,
      phase: 'idle',
      counted: false,
      everOpened: false,
      value: {},
      handles: new Set(),
      waiters: []
    }
    this.keep(state)
    const handle = new Watch(this, state)
    state.handles.add(handle)
    const opened = new Promise<WatchHandle>((resolve, reject) => {
      if (state.everOpened) {
        resolve(handle)
      } else {
        state.waiters.push({ resolve: () => resolve(handle), reject })
      }
    })
    if (!existing) {
      this.watches.set(key, state)
      this.sendOpen(state)
    }
    return this.bounded(opened, options, () => handle.release())
  }

  presence(namespace: string, listener: Fn<PresenceEntry[]>): () => void {
    let listeners = this.presences.get(namespace)
    if (!listeners) {
      listeners = new Set()
      this.presences.set(namespace, listeners)
      this.send(encodeFrame(ToServer.PRESENCE, { namespace, follow: true }))
    }
    listeners.add(listener)
    return () => {
      const current = this.presences.get(namespace)
      if (!current?.delete(listener) || current.size) {
        return
      }
      this.presences.delete(namespace)
      this.send(encodeFrame(ToServer.PRESENCE, { namespace, follow: false }))
    }
  }

  rpc<T = unknown>(name: string, args?: unknown, options: WaitOptions = {}): Promise<T> {
    const call = this.nextCall++
    const answered = this.call(call, () => {
      this.send(encodeFrame(ToServer.RPC, { call, name, args }))
    }) as Promise<T>
    // Given up: an answer that still comes is dropped. The server may have run it.
    return this.bounded(answered, options, () => this.calls.delete(call))
  }

  /**
   * A wait that gives up as the options say, letting go of what it waited
   * for: `giveUp` runs once, only when it does
   */
  private bounded<T>(waiting: Promise<T>, options: WaitOptions, giveUp: () => void): Promise<T> {
    const { signal, timeout, offline } = options
    const down = this.status === 'disconnected' || this.status === 'unauthenticated'
    if (signal?.aborted || (offline === 'reject' && down)) {
      giveUp()
      waiting.catch(() => undefined)
      return Promise.reject(signal?.aborted
        ? signal.reason
        : new QuorumError('unavailable', 'y-quorum: offline'))
    }
    if (!signal && timeout === undefined) {
      return waiting
    }
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const done = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', aborted)
      }
      const stop = (reason: unknown) => {
        done()
        giveUp()
        reject(reason)
      }
      const aborted = () => stop(signal!.reason)
      signal?.addEventListener('abort', aborted, { once: true })
      if (timeout !== undefined) {
        timer = setTimeout(() => stop(new QuorumError('unavailable',
          `y-quorum: no answer within ${timeout} ms`)), timeout)
      }
      waiting.then((value) => {
        done()
        resolve(value)
      }, (error: unknown) => {
        done()
        reject(error)
      })
    })
  }

  setToken(token: Token): void {
    if (typeof token === 'function' || typeof this.token !== 'function') {
      this.token = token
    }
    // Signed in again while the old token was refused: connect now, not when the wait says
    if (this.status === 'unauthenticated') {
      clearTimeout(this.reconnectTimer)
      this.connect()
      return
    }
    void (async () => {
      const value = typeof token === 'function' ? await token({ refused: false }) : token
      this.send(encodeFrame(ToServer.TOKEN, { token: value }))
    })().catch(() => undefined)
  }

  get hasUnsavedChanges(): boolean {
    return [...this.docs.values()].some(waiting)
  }

  unsaved(): Array<{ namespace: string, id: string }> {
    return [...this.docs.values()].filter(waiting).map(({ namespace, id }) => ({ namespace, id }))
  }

  async close(options: { flush?: boolean, timeout?: number } = {}): Promise<void> {
    if (this.status === 'closed') {
      return
    }
    if (options.flush) {
      const flushed = Promise.allSettled([...this.docs.values()].map((state) => this.flush(state)))
      let timer: ReturnType<typeof setTimeout> | undefined
      const late = options.timeout === undefined
        ? undefined
        : new Promise((resolve) => {
          timer = setTimeout(resolve, options.timeout)
        })
      await (late ? Promise.race([flushed, late]) : flushed)
      clearTimeout(timer)
      // Closed meanwhile, by another call or the server
      if ((this.status as Status) === 'closed') {
        return
      }
    }
    // What is open is kept on the device before the client goes
    for (const state of this.docs.values()) {
      this.keepNow(state)
    }
    await Promise.all([...this.docs.values()].map((state) => state.writes))
    if ((this.status as Status) === 'closed') {
      return
    }
    this.shutdown({ code: 'unavailable', reason: 'y-quorum: the client was closed' })
    const ws = this.ws
    this.ws = undefined
    this.welcomed = false
    ws?.close(1000)
  }

  // Documents, for handles

  release(state: DocState | WatchState): void {
    if (state.handles.size || state.phase === 'closed') {
      return
    }
    state.graceTimer = setTimeout(() => {
      state.graceTimer = undefined
      if (state.kind === 'doc' && waiting(state) && this.status !== 'closed') {
        // Closing now would lose changes on their way: close once they are stored
        state.closeWhenSaved = true
      } else {
        this.closeOpening(state)
      }
    }, this.grace)
    unref(state.graceTimer)
  }

  sendUpdate(state: DocState, layer: Layer, update: Uint8Array, claim?: ActorClaim): void {
    // Larger than a frame takes, a big paste or long offline work: sent in
    // parts, each in order, so the server gets all of it
    const frame = this.limits?.frame ?? DEFAULT_FRAME
    const parts = splitUpdate(update, Math.floor(frame * 0.75))
    if (parts.some((part) => part.length > frame)) {
      // One value larger than any frame, which no server would take: handed
      // back now rather than sent for ever, after the change that made it
      queueMicrotask(() => this.rebuild(state, {
        code: 'over-limit', reason: `y-quorum: a change larger than ${frame} bytes, in one value`
      }, true, true, [layer], update))
      return
    }
    for (const part of parts) {
      const seq = ++state.seq
      state.local.push({ layer, update: part, claim, seq })
      this.lookAgain(state)
      const header = { ref: state.ref, layer, seq, ...(claim ? { claim } : {}) }
      this.send(encodeFrame(ToServer.UPDATE, header, part))
    }
  }

  appendRecord(state: DocState, record: PendingRecord): void {
    if (state.phase === 'closed') {
      return
    }
    record.id ??= crypto.randomUUID()
    state.pendingRecords.push(record)
    const { kind, data, id, ifSeq, claim } = record
    this.keepUnsent(state, {
      kind: 'record',
      record: { kind, data, id, ...(ifSeq !== undefined ? { ifSeq } : {}), ...(claim ? { claim } : {}) }
    })
    this.lookAgain(state)
    if (this.isOpen(state)) {
      this.sendRecord(state, record)
    }
  }

  setMode(state: DocState, mode: 'reading' | 'editing', visible: boolean): void {
    state.mode = { mode, visible }
    if (this.isOpen(state)) {
      this.send(encodeFrame(ToServer.MODE, { ref: state.ref, mode, visible }))
    }
  }

  save(state: DocState, label?: string): Promise<number> {
    if (state.phase === 'closed') {
      return Promise.reject(new QuorumError('gone', 'y-quorum: the document is closed'))
    }
    const call = this.nextCall++
    return this.call(call, () => {
      const header = { ref: state.ref, call, ...(label !== undefined ? { label } : {}) }
      this.send(encodeFrame(ToServer.SAVE, header, Y.encodeStateVector(state.doc)))
    }, state).then((log) => Number(log))
  }

  flush(state: DocState): Promise<number | undefined> {
    if (state.phase === 'closed') {
      return Promise.reject(new QuorumError('gone', 'y-quorum: the document is closed'))
    }
    if (!waiting(state)) {
      return Promise.resolve(state.log || undefined)
    }
    return new Promise((resolve, reject) => {
      state.flushes.push({ resolve, reject })
    })
  }

  /** A version's content, or the content at a log position, as an update */
  versionState(state: DocState, at: string | number): Promise<Uint8Array> {
    const call = this.nextCall++
    const which = typeof at === 'number' ? { seq: at } : { id: at }
    return this.request(call, () => {
      this.send(encodeFrame(ToServer.VERSION, { ref: state.ref, call, ...which }))
    }, state).then(({ payload }) => payload)
  }

  review(state: DocState, run?: string): Promise<Unreviewed[]> {
    const call = this.nextCall++
    return this.request(call, () => {
      this.send(encodeFrame(ToServer.REVIEW, { ref: state.ref, call, ...(run !== undefined ? { run } : {}) }))
    }, state).then(({ value }) => (value as { unreviewed: Unreviewed[] }).unreviewed)
  }

  unreviewed(state: DocState): Promise<Unreviewed[]> {
    const call = this.nextCall++
    return this.request(call, () => {
      this.send(encodeFrame(ToServer.UNREVIEWED, { ref: state.ref, call }))
    }, state).then(({ value }) => value as Unreviewed[])
  }

  restore(state: DocState, id: string): Promise<number> {
    const call = this.nextCall++
    return this.request(call, () => {
      this.send(encodeFrame(ToServer.RESTORE, { ref: state.ref, call, id }))
    }, state).then(({ value }) => Number((value as { log: number }).log))
  }

  // The connection

  private connect(): void {
    if (this.status === 'closed') {
      return
    }
    this.setStatus('connecting')
    const Socket = this.options.WebSocket ?? globalThis.WebSocket
    let ws: WebSocket
    try {
      ws = new Socket(this.options.url)
    } catch {
      // A socket that could not even be made, offline say: tried again as a lost one is
      this.disconnected(1006)
      return
    }
    ws.binaryType = 'arraybuffer'
    this.ws = ws
    ws.onopen = () => {
      void this.hello(ws)
    }
    ws.onmessage = (event: MessageEvent) => {
      if (ws !== this.ws) {
        return
      }
      this.lastReceived = Date.now()
      const data: unknown = event.data
      if (data instanceof ArrayBuffer) {
        this.receive(new Uint8Array(data))
      } else if (ArrayBuffer.isView(data)) {
        this.receive(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
      }
    }
    ws.onclose = (event: CloseEvent) => {
      if (ws === this.ws) {
        this.disconnected(event.code)
      }
    }
  }

  private async hello(ws: WebSocket): Promise<void> {
    let token: string
    try {
      token = typeof this.token === 'function' ? await this.token({ refused: this.refused }) : this.token
    } catch {
      // No token now: try again later, as for any other failed connection
      ws.close()
      return
    }
    if (ws !== this.ws || ws.readyState !== SOCKET_OPEN) {
      return
    }
    ws.send(encodeFrame(ToServer.HELLO, { protocol: PROTOCOL_VERSION, token }))
    this.lastReceived = Date.now()
    clearInterval(this.pingTimer)
    this.pingTimer = setInterval(() => this.keepAlive(ws), PING_INTERVAL)
    unref(this.pingTimer)
  }

  private keepAlive(ws: WebSocket): void {
    if (ws !== this.ws) {
      return
    }
    // Sending a lot, or waiting for a large document, is not silence: given
    // longer, so a slow link finishes rather than starts over for ever
    const busy = ws.bufferedAmount > 0 || [...this.docs.values()].some((state) => state.phase === 'opening')
    if (Date.now() - this.lastReceived > (busy ? SILENCE_TIMEOUT * 5 : SILENCE_TIMEOUT)) {
      // A dead connection can take minutes to report its close: give up on it now
      this.ws = undefined
      ws.close()
      this.disconnected(1006)
      return
    }
    if (ws.readyState === SOCKET_OPEN) {
      ws.send(encodeFrame(ToServer.PING, {}))
    }
  }

  private disconnected(code: number): void {
    this.ws = undefined
    this.welcomed = false
    clearInterval(this.pingTimer)
    this.pingTimer = undefined
    this.refs.clear()
    for (const state of [...this.docs.values(), ...this.watches.values()]) {
      state.phase = 'idle'
      if (state.kind === 'doc') {
        this.syncedAgain(state)
        // Others' carets are unknown until the documents are open again
        const others = [...state.awareness.getStates().keys()]
          .filter((client) => client !== state.awareness.clientID)
        removeAwarenessStates(state.awareness, others, this.remote)
        // And their clocks: what the server sends of them when the document is
        // open again is current, whatever clock it has
        for (const client of others) {
          state.awareness.meta.delete(client)
        }
      }
    }
    for (const [call, entry] of this.calls) {
      if (entry.sent) {
        // It may or may not have been carried out: only the app can tell whether to retry
        this.calls.delete(call)
        entry.reject(new QuorumError('unavailable', 'y-quorum: the connection was lost'))
      }
    }
    if (this.status === 'closed') {
      return
    }
    if (code === CloseCode.UNAUTHENTICATED && this.pinned !== undefined && typeof this.token === 'function') {
      // Welcomed before, so the token ran out or was revoked: a new one is
      // asked for, slowly, and nothing open or unsent is let go meanwhile
      this.refused = true
      this.setStatus('unauthenticated')
      const delay = Math.min(REFUSED_CAP, REFUSED_START * 2 ** this.attempts++)
      this.reconnectTimer = setTimeout(() => this.connect(), delay / 2 + Math.random() * delay / 2)
      this.holdForUnsaved(this.reconnectTimer)
      return
    }
    if (code >= 4400 && code <= 4499) {
      const reason = `y-quorum: closed by the server (${code})`
      this.shutdown({ code: reasonOfClose(code), reason })
      return
    }
    this.setStatus('disconnected')
    const delay = Math.min(BACKOFF_CAP, BACKOFF_START * 2 ** this.attempts++)
    this.reconnectTimer = setTimeout(() => this.connect(), delay / 2 + Math.random() * delay / 2)
    this.holdForUnsaved(this.reconnectTimer)
  }

  // Coming back keeps a process running only while something waits to be
  // stored: a worker that is done may exit, one with changes on their way not
  private holdForUnsaved(timer: ReturnType<typeof setTimeout>): void {
    if (!this.hasUnsavedChanges) {
      unref(timer)
    }
  }

  /** Closes the client for good: no reconnecting */
  private shutdown(refusal: Refusal): void {
    this.setStatus('closed')
    this.stopWaking()
    clearTimeout(this.reconnectTimer)
    clearInterval(this.pingTimer)
    this.settleReady?.reject(new QuorumError(refusal.code, refusal.reason))
    this.settleReady = undefined
    for (const state of [...this.docs.values(), ...this.watches.values()]) {
      clearTimeout(state.graceTimer)
      if (this.welcomed && state.kind === 'doc') {
        this.removeLocalAwareness(state)
      }
      this.drop(state, refusal)
    }
    for (const entry of this.calls.values()) {
      entry.reject(new QuorumError(refusal.code, refusal.reason))
    }
    this.calls.clear()
  }

  private setStatus(status: Status): void {
    if (this.status !== status) {
      this.status = status
      this.events.emit('status', status)
      for (const state of this.docs.values()) {
        this.syncedAgain(state)
      }
    }
  }

  private send(frame: Uint8Array): void {
    // Before WELCOME the server takes nothing but HELLO; what is not sent now
    // is sent again when the connection is back
    if (this.welcomed && this.ws?.readyState === SOCKET_OPEN) {
      this.ws.send(frame)
    }
  }

  private call(call: number, send: () => void, state?: DocState): Promise<unknown> {
    return this.request(call, send, state).then(({ value }) => value)
  }

  /** A call answered with a value, and with a payload for some */
  private request(
    call: number,
    send: () => void,
    state?: DocState
  ): Promise<{ value: unknown, payload: Uint8Array }> {
    if (this.status === 'closed') {
      return Promise.reject(new QuorumError('unavailable', 'y-quorum: the client is closed'))
    }
    return new Promise((resolve, reject) => {
      const entry: Call = {
        resolve: (value, payload) => resolve({ value, payload }), reject, send, sent: false, state
      }
      this.calls.set(call, entry)
      if (this.welcomed) {
        entry.sent = true
        send()
      }
    })
  }

  // Frames from the server

  private receive(data: Uint8Array): void {
    const frame = decodeFrame(data)
    if (!frame) {
      return
    }
    if (isFrame(frame, ToClient.WELCOME)) {
      this.welcome(frame.header)
    } else if (isFrame(frame, ToClient.REFUSED)) {
      this.events.emit('refused', frame.header)
      // Not checked is not refused: the client tries again, and `ready` waits
      if (frame.header.code !== 'unavailable') {
        this.settleReady?.reject(new QuorumError(frame.header.code, frame.header.reason))
        this.settleReady = undefined
      }
    } else if (isFrame(frame, ToClient.RESULT)) {
      const { call, ok, value, code, reason } = frame.header
      const entry = this.calls.get(call)
      this.calls.delete(call)
      if (ok) {
        entry?.resolve(value, frame.payload)
      } else {
        entry?.reject(new QuorumError(code ?? 'invalid', reason ?? 'y-quorum: the call failed'))
      }
    } else if (isFrame(frame, ToClient.SAVED)) {
      this.calls.get(frame.header.call)?.resolve(frame.header.log, frame.payload)
      this.calls.delete(frame.header.call)
    } else if (isFrame(frame, ToClient.PRESENCE)) {
      for (const listener of [...this.presences.get(frame.header.namespace) ?? []]) {
        try {
          listener(frame.header.entries)
        } catch (error) {
          // An app's listener failing must not keep the others from hearing
          queueMicrotask(() => {
            throw error
          })
        }
      }
    } else if (isFrame(frame, ToClient.PONG)) {
      // Receiving it is all that counts
    } else {
      this.receiveForRef(frame)
    }
  }

  private welcome(welcome: Welcome): void {
    const who = `${welcome.principal.kind}:${welcome.principal.id}`
    if (this.pinned !== undefined && who !== this.pinned) {
      // Someone else signed in meanwhile: nothing open, unsent or asked for
      // goes out as theirs. A client is one person's; make another for them.
      const refusal: Refusal = {
        code: 'principal-changed',
        reason: 'y-quorum: the token is for someone else now; make a new client for them'
      }
      const ws = this.ws
      this.ws = undefined
      this.events.emit('refused', refusal)
      this.shutdown(refusal)
      ws?.close(1000)
      return
    }
    this.pinned = who
    this.kept ??= this.keptFor(who)
    this.refused = false
    this.welcomed = true
    // A server that welcomes and then drops is no better than one that does
    // not answer: the wait grows until a document has opened
    if (!this.docs.size && !this.watches.size) {
      this.attempts = 0
    }
    this.principal = welcome.principal
    this.limits = welcome.limits
    this.settleReady?.resolve(welcome)
    this.settleReady = undefined
    for (const state of [...this.docs.values(), ...this.watches.values()]) {
      this.sendOpen(state)
    }
    for (const namespace of this.presences.keys()) {
      this.send(encodeFrame(ToServer.PRESENCE, { namespace, follow: true }))
    }
    // After the documents' OPEN frames, so a save names a document the server has open
    for (const entry of this.calls.values()) {
      if (!entry.sent) {
        entry.sent = true
        entry.send()
      }
    }
    this.setStatus('connected')
  }

  private receiveForRef(frame: Frame): void {
    const header = frame.header
    if (!('ref' in header)) {
      return
    }
    const state = this.refs.get(header.ref)
    if (!state) {
      return // an opening this client has already left
    }
    if (isFrame(frame, ToClient.CLOSED)) {
      this.closedByServer(state, frame.header)
    } else if (state.kind === 'watch') {
      if (isFrame(frame, ToClient.OPENED)) {
        this.watchOpened(state, toRecord(frame.header.projection))
      } else if (isFrame(frame, ToClient.PROJECTION)) {
        state.value = toRecord(frame.header.projection)
        emitAll(state.handles, 'change', state.value)
      }
    } else if (isFrame(frame, ToClient.OPENED)) {
      this.opened(state, frame.header, frame.payload)
    } else if (isFrame(frame, ToClient.UPDATE)) {
      state.log = Math.max(state.log, frame.header.log ?? 0)
      Y.applyUpdate(layerDoc(state, frame.header.layer), frame.payload, this.remote)
    } else if (isFrame(frame, ToClient.AWARENESS)) {
      applyAwarenessUpdate(state.awareness, frame.payload, this.remote)
    } else if (isFrame(frame, ToClient.ACK)) {
      const { reverted } = frame.header
      if (reverted) {
        const updates = state.local.filter((entry) => entry.seq === frame.header.seq).map((entry) => entry.update)
        emitAll(state.handles, 'reverted', { ...reverted, updates })
      }
      this.acked(state, frame.header.seq, frame.header.log)
    } else if (isFrame(frame, ToClient.REJECTED)) {
      this.rejected(state, frame.header, frame.payload)
    } else if (isFrame(frame, ToClient.POLICY)) {
      state.capabilities = frame.header.capabilities
      emitAll(state.handles, 'capabilities', state.capabilities)
    } else if (isFrame(frame, ToClient.RECORDS)) {
      state.records.push(...frame.header.records)
      emitAll(state.handles, 'records', frame.header.records)
    } else if (isFrame(frame, ToClient.MESSAGE)) {
      emitAll(state.handles, 'message', frame.header.message)
    } else if (isFrame(frame, ToClient.VERSIONS)) {
      const added = frame.header.versions.filter((version) => !state.versions.some((known) => known.id === version.id))
      state.versions.push(...added)
      emitAll(state.handles, 'versions', added)
    } else if (isFrame(frame, ToClient.ATTRIBUTIONS)) {
      this.attributed(state, frame.header.layer, Y.decodeContentMap(frame.payload))
    } else if (isFrame(frame, ToClient.PEOPLE)) {
      Object.assign(state.people, frame.header.people)
      emitAll(state.handles, 'people', frame.header.people)
    }
  }

  // ---- Kept on the device ----------------------------------------------

  /** The person's copies, opened once; unused ones let go */
  private keptFor(person: string): Promise<PersonStore | undefined> | undefined {
    const local = this.options.local
    if (!local) {
      return undefined
    }
    return local.open(person).then((store) => {
      void store.evict({ budget: local.budget, unusedFor: local.unusedFor })
        .catch((error: unknown) => this.localFailed(error))
      return store
    }, (error: unknown) => {
      this.localFailed(error)
      return undefined
    })
  }

  private localFailed(error: unknown): void {
    this.events.emit('local-error', error instanceof Error ? error : new Error(String(error)))
  }

  // What the device keeps of a document, in before the first OPEN: the copy,
  // and what was written and never stored, by this client or one gone since.
  // All of it goes in as the server's would, and the OPEN brings what the
  // server lacks; unsent work is waited for as this client's own.
  private async restoreKept(state: DocState): Promise<void> {
    const store = await this.kept
    if (!store) {
      return
    }
    let kept: Awaited<ReturnType<PersonStore['read']>>
    try {
      kept = await store.read(state.namespace, state.id)
    } catch (error) {
      this.localFailed(error)
      return
    }
    if (state.phase === 'closed') {
      return
    }
    const { copy, unsent } = kept
    if (copy) {
      Y.applyUpdate(state.doc, copy.states.content ?? Y.encodeStateAsUpdate(new Y.Doc()), this.remote)
      if (copy.states.comments) {
        Y.applyUpdate(state.commentsDoc, copy.states.comments, this.remote)
      }
      if (copy.states.suggestions) {
        state.forked = true
        Y.applyUpdate(state.suggestionsDoc, copy.states.suggestions, this.remote)
        Y.applyUpdate(state.suggestionsDoc, Y.encodeStateAsUpdate(state.doc), this.remote)
      }
      state.type = copy.type
      state.incarnation = copy.incarnation
      state.log = copy.log
      state.capabilities = copy.capabilities ?? state.capabilities
      state.layers = copy.layers ?? state.layers
      // Work in the copy the server has not stored yet, this tab's before or
      // another's: waited for as this client's own, and sent with the OPEN
      const writers = new Map((copy.writers ?? []).map(({ client, from }) => [client, from]))
      for (const layer of writers.size ? (['content', 'comments', 'suggestions'] as const) : []) {
        const of = layerDoc(state, layer)
        const theirs = Y.createIdSet()
        Y.createInsertSetFromStructStore(of.store, false).clients.forEach((ranges, client) => {
          const from = writers.get(client)
          if (from === undefined) {
            return
          }
          // Only what was written after the server last had all of it
          for (const range of ranges.getIds()) {
            const start = Math.max(range.clock, from)
            const end = range.clock + range.len
            if (start < end) {
              theirs.add(client, start, end - start)
            }
          }
        })
        if (!theirs.isEmpty()) {
          const update = Y.intersectUpdateWithContentIds(Y.encodeStateAsUpdate(of), Y.createContentIds(theirs, Y.createIdSet()))
          state.local.push({ layer, update })
        }
      }
      writers.forEach((from, writer) => state.writers.set(writer, from))
    }
    for (const row of unsent) {
      if (row.kind === 'update') {
        Y.applyUpdate(layerDoc(state, row.layer), row.update, this.remote)
        state.local.push({ layer: row.layer, update: row.update, ...(row.claim ? { claim: row.claim } : {}) })
      } else {
        state.pendingRecords.push({ ...row.record })
      }
      state.unsentKeys.push({ key: row.key, ...(row.kind === 'record' ? { record: row.record.id } : {}) })
    }
    if (copy) {
      // Opened from what is kept: the handle has it now, offline too
      state.everOpened = true
      for (const waiter of state.waiters.splice(0)) {
        waiter.resolve()
      }
    }
    this.lookAgain(state)
  }

  /** Keeps what was written here and not yet stored, before it goes */
  private keepUnsent(state: DocState, unsent: DistributiveOmit<Unsent, 'namespace' | 'id'>): void {
    const kept = this.kept
    if (!kept || state.forgotten) {
      return
    }
    state.writing++
    this.syncedAgain(state)
    state.writes = state.writes.then(async () => {
      const store = await kept
      if (store && !state.forgotten) {
        const key = await store.addUnsent({ ...unsent, namespace: state.namespace, id: state.id })
        state.unsentKeys.push({ key, ...(unsent.kind === 'record' ? { record: unsent.record.id } : {}) })
      }
    }).catch((error: unknown) => this.localFailed(error)).finally(() => {
      state.writing--
      this.syncedAgain(state)
    })
  }

  // Everything written here, and taken over from what was kept, is stored:
  // the rows of it go. Rows written after this are queued after it, and stay.
  private unsentStored(state: DocState): void {
    const kept = this.kept
    if (!kept) {
      return
    }
    state.writes = state.writes.then(async () => {
      const store = await kept
      const keys = state.unsentKeys.splice(0).map(({ key }) => key)
      if (store && keys.length) {
        await store.dropUnsent(keys)
      }
    }).catch((error: unknown) => this.localFailed(error))
    for (const writer of state.writers.keys()) {
      state.storedWriters.add(writer)
    }
    state.writers.clear()
    this.keepSoon(state)
  }

  // Kept a while after the server's changes, and at once after the person's own
  private keepSoon(state: DocState, own = false): void {
    if (!this.kept || state.forgotten || (state.keepTimer && !own)) {
      return
    }
    if (state.keepTimer && state.keepingSoon) {
      return
    }
    clearTimeout(state.keepTimer)
    state.keepingSoon = own
    state.keepTimer = setTimeout(() => {
      state.keepTimer = undefined
      this.keepNow(state)
    }, own ? KEEP_OWN_AFTER : KEEP_AFTER)
    unref(state.keepTimer)
  }

  /** Keeps the document's copy now, as it shows: merged with what is kept, or replacing it after a refusal */
  private keepNow(state: DocState): void {
    clearTimeout(state.keepTimer)
    state.keepTimer = undefined
    const kept = this.kept
    // Nothing to keep before the server or a copy said what it is
    if (!kept || state.forgotten || !state.incarnation || state.aside) {
      return
    }
    const replace = state.replaceCopy === true
    state.replaceCopy = false
    const changes = state.changes
    const stored = [...state.storedWriters]
    const copy = {
      type: state.type,
      incarnation: state.incarnation,
      states: {
        content: Y.encodeStateAsUpdate(state.doc),
        comments: Y.encodeStateAsUpdate(state.commentsDoc),
        ...(state.forked ? { suggestions: Y.encodeStateAsUpdate(state.suggestionsDoc) } : {})
      },
      log: state.log,
      capabilities: state.capabilities,
      layers: state.layers,
      writers: [...state.writers].map(([client, from]) => ({ client, from }))
    }
    state.writing++
    this.syncedAgain(state)
    state.writes = state.writes.then(async () => {
      const store = await kept
      if (store && !state.forgotten) {
        await store.keep(state.namespace, state.id, copy, { replace, stored })
        stored.forEach((writer) => state.storedWriters.delete(writer))
        state.keptChanges = Math.max(state.keptChanges, changes)
      }
    }).catch((error: unknown) => this.localFailed(error)).finally(() => {
      state.writing--
      this.syncedAgain(state)
    })
  }

  /** Lets go of what the device keeps of a document; for good, or until the document is kept again */
  private forgetCopy(state: DocState, forever = true): void {
    const kept = this.kept
    clearTimeout(state.keepTimer)
    state.keepTimer = undefined
    state.forgotten ||= forever
    if (!kept) {
      return
    }
    state.unsentKeys = []
    state.writes = state.writes.then(async () => {
      const store = await kept
      await store?.letGoOf(state.namespace, state.id)
    }).catch((error: unknown) => this.localFailed(error))
  }

  /**
   * Keeps what the server could not take as handed back, readable: only what
   * the person wrote, worked out from the document before it goes. A record
   * alone, or a layer's updates; their unsent rows go with it.
   */
  private handBack(
    state: DocState, why: HandedBackWhy, layer: Layer | undefined, updates: Uint8Array[],
    record?: { kind: string, data: unknown, id?: string }
  ): void {
    const kept = this.kept
    if (!kept || state.forgotten || (!updates.length && !record)) {
      return
    }
    const mine = Y.mergeIdSets(updates.map((update) => Y.createContentIdsFromUpdate(update).inserts))
    const work = {
      namespace: state.namespace,
      id: state.id,
      type: state.type,
      why,
      at: Date.now(),
      written: layer === 'content' ? writtenIn(state.content, mine) : [],
      updates,
      ...(record ? { record: { kind: record.kind, data: record.data } } : {})
    }
    // Which rows, once every row written before is known: one still being
    // written when the server answered would otherwise stay, and go out again
    state.writes = state.writes.then(async () => {
      const gone = state.unsentKeys.filter((row) => (record ? row.record === record.id : row.record === undefined))
      state.unsentKeys = state.unsentKeys.filter((row) => !gone.includes(row))
      const store = await kept
      await store?.handBack(work, gone.map(({ key }) => key))
    }).catch((error: unknown) => this.localFailed(error))
  }

  async handedBack(): Promise<HandedBack[]> {
    const store = await this.kept
    return store ? store.handedBack() : []
  }

  async letGo(work: HandedBack): Promise<void> {
    const store = await this.kept
    await store?.letGo(work.key)
  }

  async forget(): Promise<void> {
    const kept = this.kept
    this.kept = undefined
    for (const state of this.docs.values()) {
      state.forgotten = true
      clearTimeout(state.keepTimer)
      this.syncedAgain(state)
    }
    await Promise.all([...this.docs.values()].map((state) => state.writes))
    const store = await kept
    await store?.forget()
  }

  // Opening and closing

  private createDoc(key: string, namespace: string, id: string): DocState {
    const doc = new Y.Doc()
    const state: DocState = {
      kind: 'doc',
      key,
      namespace,
      id,
      ref: 0,
      phase: 'idle',
      counted: false,
      everOpened: false,
      doc,
      content: doc.get('content'),
      commentsDoc: new Y.Doc(),
      suggestionsDoc: newFork(),
      forked: false,
      layers: [],
      awareness: noPresence(new Awareness(doc)),
      detach: () => undefined,
      type: '',
      incarnation: '',
      capabilities: { read: false, write: false },
      records: [],
      attributions: new Map(),
      people: {},
      versions: [],
      log: 0,
      renderers: new Set(),
      diffRenderers: new Set(),
      seq: 0,
      local: [],
      pendingRecords: [],
      changed: false,
      rebuilt: [],
      typed: {},
      closeWhenSaved: false,
      unsaved: false,
      synced: false,
      saving: 'saved',
      unsentKeys: [],
      writing: 0,
      writers: new Map(),
      storedWriters: new Set(),
      changes: 0,
      keptChanges: 0,
      writes: Promise.resolve(),
      flushes: [],
      claims: new WeakMap(),
      handles: new Set(),
      waiters: []
    }
    this.listen(state)
    return state
  }

  /** Sends a document's local changes and presence from now on */
  private listen(state: DocState, docs: LayerDocs = docsOf(state)): void {
    const { doc, commentsDoc, suggestionsDoc } = docs
    const { awareness } = state
    const onUpdateOf = (layer: Layer) => (
      update: Uint8Array,
      origin: unknown,
      _doc: Y.Doc,
      tr: Y.Transaction
    ) => {
      // The content flows into its fork, from here or from the server, and
      // is never sent as a suggestion
      if (layer === 'content' && state.forked) {
        Y.applyUpdate(suggestionsDoc, update, this.remote)
      }
      this.keepSoon(state)
      if (origin === this.remote) {
        return
      }
      // A diff renderer passes the content on to the fork too, under no
      // origin, and its listener may run before the one above: what the
      // content already has is not suggested, whoever brought it
      if (layer === 'suggestions' && !tr.local && origin !== REVERT && inContent(doc, tr)) {
        return
      }
      if (layer === 'content') {
        state.changed = true
      }
      const claim = typeof origin === 'object' && origin !== null
        ? state.claims.get(origin)
        : undefined
      if (claim) {
        this.keepUnsent(state, { kind: 'update', layer, update, claim })
      } else if (this.kept && !state.forgotten) {
        // In the copy, kept in a moment: one write for a burst of typing. Its
        // unsent writes begin where this change does
        const writer = layerDoc(state, layer).clientID
        if (!state.writers.has(writer)) {
          const { inserts } = Y.createContentIdsFromUpdate(update)
          const first = inserts.clients.get(writer)?.getIds()[0]?.clock
          state.writers.set(writer, first ?? Y.decodeStateVector(Y.encodeStateVector(layerDoc(state, layer))).get(writer) ?? 0)
        }
        state.changes++
        this.keepSoon(state, true)
      }
      if (this.isOpen(state)) {
        this.sendUpdate(state, layer, update, claim)
      } else {
        // Sent with the rest of what the server lacks once the document is open:
        // offline typing is one update per layer and claim, not one per key
        const last = state.local.at(-1)
        if (last && last.seq === undefined && last.layer === layer && last.claim === claim &&
          last.update.length + update.length < MERGE_LIMIT) {
          last.update = Y.mergeUpdates([last.update, update])
        } else {
          state.local.push({ layer, update, claim })
        }
        this.lookAgain(state)
      }
    }
    const onUpdate = onUpdateOf('content')
    const onComments = onUpdateOf('comments')
    const onSuggestions = onUpdateOf('suggestions')
    const onAwareness = (
      { added, updated, removed }: { added: number[], updated: number[], removed: number[] },
      origin: unknown
    ) => {
      const own = [...added, ...updated, ...removed].includes(awareness.clientID)
      if (origin !== this.remote && own && this.isOpen(state)) {
        const update = encodeAwarenessUpdate(awareness, [awareness.clientID])
        this.send(encodeFrame(ToServer.AWARENESS, { ref: state.ref }, update))
      }
    }
    doc.on('update', onUpdate)
    commentsDoc.on('update', onComments)
    suggestionsDoc.on('update', onSuggestions)
    awareness.on('update', onAwareness)
    state.detach = () => {
      doc.off('update', onUpdate)
      commentsDoc.off('update', onComments)
      suggestionsDoc.off('update', onSuggestions)
      awareness.off('update', onAwareness)
    }
  }

  private isOpen(state: DocState): boolean {
    return state.phase === 'open' && this.welcomed
  }

  /** A state wanted again before its grace period ran out */
  private keep(state: DocState | WatchState): void {
    clearTimeout(state.graceTimer)
    state.graceTimer = undefined
    if (state.kind === 'doc') {
      state.closeWhenSaved = false
    }
  }

  private sendOpen(state: DocState | WatchState): void {
    clearTimeout(state.retryTimer)
    state.retryTimer = undefined
    if (state.kind === 'doc') {
      this.syncedAgain(state)
    }
    if (!this.welcomed || state.phase === 'closed') {
      return
    }
    if (!state.counted) {
      const limit = state.kind === 'doc' ? this.limits?.open : this.limits?.watch
      const all: Opening[] = state.kind === 'doc'
        ? [...this.docs.values()]
        : [...this.watches.values()]
      if (limit !== undefined && all.filter((other) => other.counted).length >= limit) {
        const what = state.kind === 'doc' ? 'open' : 'watched'
        this.fail(state, new QuorumError('over-limit', `y-quorum: too many documents ${what}`))
        return
      }
      state.counted = true
    }
    if (state.kind === 'doc' && state.restoring) {
      return
    }
    const ref = this.nextRef++
    state.ref = ref
    state.phase = 'opening'
    this.refs.set(ref, state)
    if (state.kind === 'doc') {
      this.syncedAgain(state)
    }
    const { namespace, id } = state
    if (state.kind === 'watch') {
      const header = { ref, namespace, id, mode: 'watch' as const, paths: state.paths }
      this.send(encodeFrame(ToServer.OPEN, header))
      return
    }
    state.seq = 0
    for (const entry of [...state.local, ...state.pendingRecords]) {
      entry.seq = undefined
    }
    const { doc, commentsDoc, suggestionsDoc } = docsOf(state)
    const header = {
      ref,
      namespace,
      id,
      mode: 'open' as const,
      clientId: doc.clientID,
      ...(state.incarnation ? { incarnation: state.incarnation } : {}),
      layers: {
        comments: toBase64(Y.encodeStateVector(commentsDoc)),
        ...(state.forked ? { suggestions: toBase64(Y.encodeStateVector(suggestionsDoc)) } : {})
      }
    }
    this.send(encodeFrame(ToServer.OPEN, header, Y.encodeStateVector(doc)))
  }

  private opened(state: DocState, header: Headers[typeof ToClient.OPENED], missing: Uint8Array) {
    if (state.incarnation && header.incarnation !== state.incarnation) {
      // The document was wiped or reseeded since: this copy is of another one
      this.forgetCopy(state, false)
      const refusal = { code: 'gone' as const, reason: 'y-quorum: the document was replaced on the server' }
      this.rebuild(state, refusal, true, state.local.length > 0, ['content', 'comments'])
      return
    }
    // The layers rebuilt aside take the old ones' place, the server's state
    // going into them now: the handle never shows an empty document
    this.swapAside(state)
    if (missing.length) {
      Y.applyUpdate(state.doc, missing, this.remote)
    }
    const comments = header.layers?.comments
    if (comments) {
      Y.applyUpdate(state.commentsDoc, fromBase64(comments.missing), this.remote)
    }
    const suggestions = header.layers?.suggestions
    if (suggestions) {
      Y.applyUpdate(state.suggestionsDoc, fromBase64(suggestions.missing), this.remote)
      if (!state.forked) {
        // From now on the fork follows the content; first what this client has
        state.forked = true
        Y.applyUpdate(state.suggestionsDoc, Y.encodeStateAsUpdate(state.doc), this.remote)
      }
    }
    state.type = header.type
    state.layers = (['comments', 'suggestions'] as const).filter((layer) => header.layers?.[layer])
    state.incarnation = header.incarnation
    state.capabilities = header.capabilities
    state.records = header.records ?? state.records
    state.versions = header.versions ?? state.versions
    state.log = Math.max(state.log, header.seq)
    state.people = { ...header.people }
    // The whole of who wrote what, again after every opening
    for (const [layer, encoded] of Object.entries(header.attributions ?? {}) as Array<[Layer, string]>) {
      this.attributed(state, layer, Y.decodeContentMap(fromBase64(encoded)))
    }
    state.phase = 'open'
    state.retries = 0
    this.attempts = 0
    // Everything the server lacks, offline changes and unacknowledged ones
    // alike, in one update. What an agent wrote goes first, in order with the
    // rest, each with its claim, so it stays the agent's; what it holds is then
    // in the server's copy, and the update after it only brings what it lacks.
    const local = state.local
    state.local = []
    if (local.some((entry) => entry.claim)) {
      for (const run of runsOf(local)) {
        this.sendUpdate(state, run.layer, Y.mergeUpdates(run.updates), run.claim)
      }
    }
    const serverState = header.stateVector ? fromBase64(header.stateVector) : undefined
    const diff = Y.encodeStateAsUpdate(state.doc, serverState)
    if (hasContent(diff)) {
      this.sendUpdate(state, 'content', diff)
    }
    if (comments) {
      const commentsDiff = Y.encodeStateAsUpdate(state.commentsDoc, fromBase64(comments.stateVector))
      if (hasContent(commentsDiff)) {
        this.sendUpdate(state, 'comments', commentsDiff)
      }
    }
    if (suggestions) {
      const suggested = Y.encodeStateAsUpdate(state.suggestionsDoc, fromBase64(suggestions.stateVector))
      if (hasContent(suggested)) {
        this.sendUpdate(state, 'suggestions', suggested)
      }
    }
    if (state.mode) {
      this.send(encodeFrame(ToServer.MODE, { ref: state.ref, ...state.mode }))
    }
    if (state.awareness.getLocalState() !== null) {
      const update = encodeAwarenessUpdate(state.awareness, [state.awareness.clientID])
      this.send(encodeFrame(ToServer.AWARENESS, { ref: state.ref }, update))
    }
    for (const record of state.pendingRecords) {
      this.sendRecord(state, record)
    }
    state.everOpened = true
    // A copy on the device from the first opening on, not a while later
    this.keepNow(state)
    for (const waiter of state.waiters.splice(0)) {
      waiter.resolve()
    }
    for (const layer of state.rebuilt.splice(0)) {
      const typed = state.typed[layer] ?? []
      delete state.typed[layer]
      emitAll(state.handles, 'rebuilt', { doc: layerDoc(state, layer), layer, typed })
    }
    // Nothing the server lacked after all: stored before the connection went
    this.lookAgain(state, 'stored')
  }

  private watchOpened(state: WatchState, value: Record<string, unknown>): void {
    state.phase = 'open'
    state.retries = 0
    this.attempts = 0
    state.value = value
    if (state.everOpened) {
      emitAll(state.handles, 'change', value)
    }
    state.everOpened = true
    for (const waiter of state.waiters.splice(0)) {
      waiter.resolve()
    }
  }

  /** Who wrote what in a change, or in all of a layer: kept, and shown by the renderers */
  private attributed(state: DocState, layer: Layer, attributions: Y.ContentMap): void {
    // One map per layer, added to in place: renderers given it read it as content arrives
    const kept = state.attributions.get(layer)
    if (kept) {
      Y.insertIntoIdMap(kept.inserts, attributions.inserts)
      Y.insertIntoIdMap(kept.deletes, attributions.deletes)
    } else {
      state.attributions.set(layer, Y.createContentMap(
        Y.mergeIdMaps([attributions.inserts]),
        Y.mergeIdMaps([attributions.deletes])
      ))
    }
    if (layer === 'content') {
      for (const renderer of state.renderers) {
        renderer.add(attributions)
      }
    }
    // Suggestions shown before who made them was known, such as one's own:
    // attributed now, and shown again
    if (layer === 'suggestions') {
      for (const renderer of state.diffRenderers) {
        const inserts = Y.intersectSets(attributions.inserts, Y.createIdSetFromIdMap(renderer.inserts))
        const deletes = Y.intersectSets(attributions.deletes, Y.createIdSetFromIdMap(renderer.deletes))
        if (inserts.isEmpty() && deletes.isEmpty()) {
          continue
        }
        renderer.inserts = Y.mergeIdMaps([Y.diffIdMap(renderer.inserts, inserts), inserts])
        renderer.deletes = Y.mergeIdMaps([Y.diffIdMap(renderer.deletes, deletes), deletes])
        renderer.emit('change', [Y.mergeIdSets([Y.createIdSetFromIdMap(inserts), Y.createIdSetFromIdMap(deletes)]), null, false])
      }
    }
    emitAll(state.handles, 'attributions', { layer, attributions })
  }

  private sendRecord(state: DocState, record: PendingRecord): void {
    record.seq = ++state.seq
    const { kind, data, claim, id, ifSeq } = record
    const header = {
      ref: state.ref, seq: record.seq, kind, data, id, ...(claim ? { claim } : {}),
      ...(ifSeq !== undefined ? { ifSeq } : {})
    }
    this.send(encodeFrame(ToServer.RECORD, header))
  }

  private acked(state: DocState, seq: number, log: number): void {
    state.log = Math.max(state.log, log)
    state.pendingRecords = state.pendingRecords.filter((record) => record.seq !== seq)
    state.local = state.local.filter((entry) => entry.seq !== seq)
    this.lookAgain(state, log)
  }

  /**
   * Whether something waits to be stored, looked at again after a change to
   * what does: the app is told when that begins, and when it is all stored.
   * `log` is given when what was taken off was stored, not handed back.
   */
  private lookAgain(state: DocState, log?: number | 'stored'): void {
    this.syncedAgain(state)
    const now = waiting(state)
    if (now === state.unsaved) {
      return
    }
    state.unsaved = now
    if (now) {
      // Coming back now holds the process: there is something to store
      (this.reconnectTimer as { ref?: () => void } | undefined)?.ref?.()
      emitAll(state.handles, 'unsaved', {})
    } else if (log !== undefined) {
      this.allSaved(state, log === 'stored' ? undefined : log)
    }
  }

  // Whether the document is in step with the server now, and where its work
  // is, told when they change
  private syncedAgain(state: DocState): void {
    const now = state.phase === 'open' && this.welcomed && !waiting(state)
    if (now !== state.synced) {
      state.synced = now
      emitAll(state.handles, 'synced', now)
    }
    const saving: Saving = !waiting(state)
      ? 'saved'
      : state.retryTimer !== undefined
        ? 'retrying'
        : this.status === 'unauthenticated'
          ? 'signed-out'
          : this.status === 'connected' && state.phase !== 'idle'
            ? 'sending'
            : this.kept && state.writing === 0 && state.keptChanges === state.changes && !state.forgotten
              ? 'kept-here'
              : 'offline'
    if (saving !== state.saving) {
      state.saving = saving
      emitAll(state.handles, 'saving', saving)
    }
  }

  private allSaved(state: DocState, log: number | undefined): void {
    this.unsentStored(state)
    emitAll(state.handles, 'saved', log === undefined ? {} : { log })
    for (const flush of state.flushes.splice(0)) {
      flush.resolve(log ?? (state.log || undefined))
    }
    if (state.closeWhenSaved) {
      this.closeOpening(state)
    }
  }

  // Those waiting for everything to be stored, told some of it never will be
  private refuseFlushes(state: DocState, code: ReasonCode, reason: string): void {
    for (const flush of state.flushes.splice(0)) {
      flush.reject(new QuorumError(code, reason))
    }
  }

  private rejected(
    state: DocState,
    header: Headers[typeof ToClient.REJECTED],
    refused: Uint8Array
  ): void {
    const { seq, code, reason } = header
    const record = state.pendingRecords.find((entry) => entry.seq === seq)
    if (record) {
      // A refused record leaves the document as it was: nothing to rebuild
      state.pendingRecords = state.pendingRecords.filter((entry) => entry !== record)
      this.handBack(state, 'refused', undefined, [], record)
      const { kind, data } = record
      this.refuseFlushes(state, code, reason)
      this.lookAgain(state)
      emitAll(state.handles, 'rejected', { code, reason, updates: [], record: { kind, data } })
      return
    }
    // Only the refused layer is rebuilt: the other's changes still stand
    const layer = state.local.find((entry) => entry.seq === seq)?.layer ?? 'content'
    const sent = state.local.some((entry) => entry.seq === seq)
    this.rebuild(state, { code, reason }, true, true, [layer], sent ? undefined : refused)
  }

  /**
   * Starts layers of the document again from the server's state under new
   * client ids: after a refusal every later change of the old one depends on
   * what the server will never have, so none of them could be stored. The
   * document is opened again; a layer kept sends what the server lacks then.
   */
  private rebuild(
    state: DocState,
    refusal: Refusal,
    close: boolean,
    announce: boolean,
    asked: Layer[],
    refused?: Uint8Array
  ): void {
    const presence = state.awareness.getLocalState()
    // What is kept held the refused work: kept anew, not merged into
    state.replaceCopy = true
    if (close && this.refs.has(state.ref)) {
      this.removeLocalAwareness(state)
      this.send(encodeFrame(ToServer.CLOSE, { ref: state.ref }))
    }
    this.refs.delete(state.ref)
    // Rebuilt again before the last was in step: built afresh from the old Y.Docs
    state.aside?.stop()
    state.aside = undefined
    state.detach()
    // Others stop seeing it with the old opening; shown again with the new
    state.awareness.setLocalState(presence)
    // The fork holds what the content had: refused content must not stay there
    // as if suggested
    const layers = asked.includes('content') && state.forked && !asked.includes('suggestions')
      ? [...asked, 'suggestions' as const]
      : asked
    // What was never stored, by layer, and the layers as they were
    const { [asked[0]]: refusedLayer = [], ...dropped } = byLayer(state.local)
    const updates = refused ? [refused, ...refusedLayer] : refusedLayer
    // Kept on the device too, readable, from the layer as it still is
    this.handBack(state, refusal.code === 'gone' ? 'replaced' : 'refused', asked[0], updates)
    const previous: Partial<Record<Layer, Y.Doc>> = {}
    for (const layer of layers) {
      previous[layer] = frozenCopy(layerDoc(state, layer))
    }
    // The new Y.Docs are built aside, and take the old ones' place once the
    // server's state is in them. Meanwhile the old ones stay, sending nothing:
    // what is written into them is kept, to hand over with `rebuilt`
    const aside: Aside = { stop: () => undefined }
    if (layers.includes('content')) {
      aside.doc = freshDoc(state.doc)
      state.incarnation = ''
      state.changed = false
    }
    if (layers.includes('comments')) {
      aside.commentsDoc = freshDoc(state.commentsDoc)
    }
    if (layers.includes('suggestions')) {
      const fork = newFork()
      while (fork.clientID === state.suggestionsDoc.clientID) {
        fork.clientID = newClientId()
      }
      aside.suggestionsDoc = fork
      state.forked = false
      // Bound to a Y.Doc no longer used: left alive, one would keep passing
      // the old fork's typing on to the content
      for (const renderer of [...state.diffRenderers]) {
        renderer.destroy()
      }
    }
    const stops = layers.map((layer) => {
      const old = layerDoc(state, layer)
      const keep = (update: Uint8Array, origin: unknown) => {
        if (origin !== this.remote) {
          (state.typed[layer] ??= []).push(update)
        }
      }
      old.on('update', keep)
      return () => old.off('update', keep)
    })
    aside.stop = () => stops.forEach((stop) => stop())
    state.aside = aside
    this.listen(state)
    state.phase = 'idle'
    state.local = []
    this.refuseFlushes(state, refusal.code, refusal.reason)
    this.lookAgain(state)
    state.rebuilt = [...new Set([...state.rebuilt, ...layers])]
    if (announce) {
      emitAll(state.handles, 'rejected', {
        ...refusal, layer: asked[0], updates, previous,
        ...(Object.keys(dropped).length ? { dropped } : {})
      })
    }
    this.sendOpen(state)
  }

  // The layers built aside take the old ones' place, for the server's state to go into
  private swapAside(state: DocState): void {
    const aside = state.aside
    if (!aside) {
      return
    }
    aside.stop()
    state.detach()
    if (aside.doc) {
      // The presence is of the content's Y.Doc, so it goes with it
      const presence = state.awareness.getLocalState()
      state.doc = aside.doc
      state.content = aside.doc.get('content')
      state.awareness.destroy()
      state.awareness = noPresence(new Awareness(aside.doc))
      state.awareness.setLocalState(presence)
    }
    if (aside.commentsDoc) {
      state.commentsDoc = aside.commentsDoc
    }
    if (aside.suggestionsDoc) {
      state.suggestionsDoc = aside.suggestionsDoc
    }
    state.aside = undefined
    this.listen(state)
  }

  private closedByServer(state: DocState | WatchState, refusal: Refusal): void {
    this.refs.delete(state.ref)
    state.phase = 'idle'
    if (state.kind === 'doc') {
      this.syncedAgain(state)
    }
    // Not now, not never: the server is full, or could not load it. Asked
    // again, waiting longer each time, and nothing written is let go.
    if (refusal.code === 'unavailable' && this.status !== 'closed') {
      state.retries = (state.retries ?? 0) + 1
      const delay = Math.min(BACKOFF_CAP, BACKOFF_START * 2 ** state.retries)
      clearTimeout(state.retryTimer)
      state.retryTimer = setTimeout(() => {
        state.retryTimer = undefined
        if (state.phase === 'idle') {
          this.sendOpen(state)
        }
      }, delay / 2 + Math.random() * delay / 2)
      if (!(state.kind === 'doc' && waiting(state))) {
        unref(state.retryTimer)
      }
      if (state.kind === 'doc') {
        this.syncedAgain(state)
      }
      return
    }
    if (state.kind === 'doc' && refusal.code === 'client-id-taken') {
      if (!state.changed) {
        // Nothing was written under the id yet: take another and carry on
        const presence = state.awareness.getLocalState()
        state.awareness.setLocalState(null)
        while (state.doc.clientID === state.awareness.clientID) {
          state.doc.clientID = newClientId()
        }
        state.awareness.clientID = state.doc.clientID
        state.awareness.setLocalState(presence)
        this.sendOpen(state)
      } else {
        this.rebuild(state, refusal, false, true, ['content'])
      }
      return
    }
    if (state.kind === 'doc' && ['gone', 'not-found', 'not-allowed'].includes(refusal.code)) {
      // Deleted, or no longer theirs to read: nothing of it stays on the device
      // but what they wrote themselves and never got stored, readable
      const why = refusal.code === 'gone' ? 'deleted' : refusal.code === 'not-found' ? 'not-found' : 'no-access'
      this.handBack(state, why, 'content', byLayer(state.local).content ?? [])
      for (const record of state.pendingRecords) {
        this.handBack(state, why, undefined, [], record)
      }
      this.forgetCopy(state)
    }
    this.fail(state, new QuorumError(refusal.code, refusal.reason))
  }

  /** Ends an opening: waiters are refused, handles told */
  private fail(state: DocState | WatchState, error: QuorumError): void {
    for (const waiter of state.waiters.splice(0)) {
      waiter.reject(error)
    }
    this.drop(state, { code: error.code, reason: error.message })
  }

  private drop(state: DocState | WatchState, refusal: Refusal): void {
    const live = state.phase !== 'closed'
    clearTimeout(state.retryTimer)
    // What was never stored goes back to the app before it hears the document
    // closed, but never to another person's: with the principal changed it is
    // only let go
    if (live && state.kind === 'doc' && refusal.code !== 'principal-changed') {
      if (state.local.length) {
        const { content = [], ...dropped } = byLayer(state.local)
        emitAll(state.handles, 'rejected', { ...refusal, layer: 'content', updates: content, dropped })
      }
      for (const { kind, data } of state.pendingRecords) {
        emitAll(state.handles, 'rejected', { ...refusal, updates: [], record: { kind, data } })
      }
    }
    state.phase = 'closed'
    this.refs.delete(state.ref)
    if (state.kind === 'doc') {
      this.syncedAgain(state)
      if (this.docs.get(state.key) === state) {
        this.docs.delete(state.key)
      }
      for (const waiter of state.waiters.splice(0)) {
        waiter.reject(new QuorumError(refusal.code, refusal.reason))
      }
      this.refuseFlushes(state, refusal.code, refusal.reason)
      // Its requests are answered by nobody now
      for (const [call, entry] of this.calls) {
        if (entry.state === state) {
          this.calls.delete(call)
          entry.reject(new QuorumError(refusal.code, refusal.reason))
        }
      }
      if (live) {
        state.aside?.stop()
        state.detach()
        state.awareness.destroy()
        emitAll(state.handles, 'closed', refusal)
      }
    } else {
      if (this.watches.get(state.key) === state) {
        this.watches.delete(state.key)
      }
      for (const waiter of state.waiters.splice(0)) {
        waiter.reject(new QuorumError(refusal.code, refusal.reason))
      }
      if (live) {
        emitAll(state.handles, 'closed', refusal)
      }
    }
  }

  /** Closes an opening nobody holds any more */
  private closeOpening(state: DocState | WatchState): void {
    if (state.handles.size || state.phase === 'closed') {
      return
    }
    if (state.kind === 'doc') {
      this.keepNow(state)
    }
    if (this.refs.has(state.ref)) {
      if (state.kind === 'doc') {
        this.removeLocalAwareness(state)
      }
      this.send(encodeFrame(ToServer.CLOSE, { ref: state.ref }))
    }
    this.drop(state, { code: 'gone', reason: 'y-quorum: released' })
  }

  /** Tells the others this client's caret is gone */
  private removeLocalAwareness(state: DocState): void {
    const { awareness } = state
    if (awareness.getLocalState() !== null) {
      removeAwarenessStates(awareness, [awareness.clientID], 'local')
    }
  }
}

/** What every handle has: listeners, to which the client delivers events */
class Listeners<E extends object> {
  readonly events = new Emitter<E>()

  on<K extends keyof E>(event: K, fn: Fn<E[K]>): () => void {
    return this.events.on(event, fn)
  }

  off<K extends keyof E>(event: K, fn: Fn<E[K]>): void {
    this.events.off(event, fn)
  }
}

class Handle extends Listeners<DocumentEvents> implements DocumentHandle {
  private released = false
  private commentsOfHandle: CommentsOfHandle | undefined
  private renderers = new Set<LiveAttributionsRenderer>()
  private diffRenderers = new Set<Y.DiffRenderer>()

  constructor(private readonly client: QuorumClient, private readonly state: DocState) {
    super()
  }

  get namespace() { return this.state.namespace }
  get id() { return this.state.id }
  get type() { return this.state.type }
  get incarnation() { return this.state.incarnation }
  get doc() { return this.state.doc }
  get content() { return this.state.content }
  get commentsDoc() { return this.state.commentsDoc }
  get suggestionsDoc() { return this.state.suggestionsDoc }

  suggestionsRenderer(
    { suggesting = true, origins }: { suggesting?: boolean, origins?: object[] } = {}
  ): Y.DiffRenderer {
    const renderer = new HandleDiffRenderer(this.state.doc, this.state.suggestionsDoc, {
      attributions: this.attributions('suggestions')
    })
    renderer.suggestionMode = suggesting
    if (origins) {
      renderer.suggestionOrigins = [...origins]
    }
    renderer.onDestroy = () => {
      this.diffRenderers.delete(renderer)
      this.state.diffRenderers.delete(renderer)
    }
    this.diffRenderers.add(renderer)
    this.state.diffRenderers.add(renderer)
    return renderer
  }
  get awareness() { return this.state.awareness }
  get capabilities() { return this.state.capabilities }
  get records() { return this.state.records }
  get people() { return this.state.people }

  attributions(layer: Layer = 'content'): Y.ContentMap {
    // Kept, so whoever holds it sees what is attributed later
    const kept = this.state.attributions.get(layer)
    if (kept) {
      return kept
    }
    const made: Y.ContentMap = Y.createContentMap()
    this.state.attributions.set(layer, made)
    return made
  }

  attributionsRenderer(options?: { withDeleted?: boolean }): Y.AttributionsRenderer {
    const renderer = new LiveAttributionsRenderer(this.attributions('content'), options)
    renderer.onDestroy = () => {
      this.renderers.delete(renderer)
      this.state.renderers.delete(renderer)
    }
    this.state.renderers.add(renderer)
    this.renderers.add(renderer)
    return renderer
  }

  get versions() { return this.state.versions }
  get log() { return this.state.log }

  async version(at: string | number): Promise<Y.Doc> {
    const doc = new Y.Doc({ gc: false })
    Y.applyUpdate(doc, await this.client.versionState(this.state, at))
    return doc
  }

  async compare(from: string | number, to?: string | number) {
    const prev = await this.version(from)
    let next: Y.Doc
    if (to !== undefined) {
      next = await this.version(to)
    } else {
      // The content as it is now, a copy, so the difference holds still
      next = new Y.Doc({ gc: false })
      Y.applyUpdate(next, Y.encodeStateAsUpdate(this.state.doc))
    }
    const renderer = Y.createDiffRenderer(prev, next, { attributions: this.attributions('content') })
    return { doc: next, content: next.get('content'), renderer }
  }

  restore(id: string): Promise<number> {
    if (this.released) {
      return Promise.reject(new QuorumError('gone', 'y-quorum: the handle was released'))
    }
    return this.client.restore(this.state, id)
  }

  review(run?: string): Promise<Unreviewed[]> {
    if (this.released) {
      return Promise.reject(new QuorumError('gone', 'y-quorum: the handle was released'))
    }
    return this.client.review(this.state, run)
  }

  unreviewed(): Promise<Unreviewed[]> {
    return this.client.unreviewed(this.state)
  }

  suggestRevert(which: ChangesOf): boolean {
    if (!this.state.forked) {
      return false
    }
    const ids = contentOf(this.attributions('content'), which)
    if (ids.inserts.isEmpty() && ids.deletes.isEmpty()) {
      return false
    }
    // Undone in the fork: what it inserted is suggested away, what it deleted
    // suggested back. Worked out on a copy and applied as not local, so a
    // renderer that lets typing into the text (suggestionMode off) leaves it a
    // suggestion; it is sent as this person's all the same.
    const scratch = new Y.Doc({ gc: false })
    Y.applyUpdate(scratch, Y.encodeStateAsUpdate(this.state.suggestionsDoc))
    const before = Y.encodeStateVector(scratch)
    // Taken back already, or nothing of it left: the fork stays as it is
    let changed = false
    scratch.on('afterTransaction', (tr: Y.Transaction) => {
      changed ||= !tr.insertSet.isEmpty() || !tr.deleteSet.isEmpty()
    })
    Y.undoContentIds(scratch, ids)
    if (changed) {
      Y.applyUpdate(this.state.suggestionsDoc, Y.encodeStateAsUpdate(scratch, before), REVERT)
    }
    return changed
  }
  get hasUnsavedChanges() { return waiting(this.state) }
  get synced() { return this.state.synced }
  get saving() { return this.state.saving }
  get rebuilding() { return this.state.aside !== undefined }

  flush(): Promise<number | undefined> {
    return this.client.flush(this.state)
  }

  get layers(): Layer[] { return [...this.state.layers] }

  get comments(): Comments {
    if (!this.state.layers.includes('comments')) {
      throw new QuorumError('invalid', `y-quorum: documents of type ${this.state.type} have no comments`)
    }
    this.commentsOfHandle ??= new CommentsOfHandle(this, () => this.client.principal)
    return this.commentsOfHandle
  }

  claimOrigin(claim: ActorClaim): object {
    const origin = { claim }
    this.state.claims.set(origin, claim)
    return origin
  }

  appendRecord(kind: string, data: unknown, { claim, ifSeq }: RecordOptions = {}): void {
    if (!this.released) {
      this.client.appendRecord(this.state, {
        kind, data, ...(claim ? { claim } : {}), ...(ifSeq !== undefined ? { ifSeq } : {})
      })
    }
  }

  setMode(mode: 'reading' | 'editing', visible = true): void {
    if (!this.released) {
      this.client.setMode(this.state, mode, visible)
    }
  }

  save(label?: string): Promise<number> {
    if (this.released) {
      return Promise.reject(new QuorumError('gone', 'y-quorum: the handle was released'))
    }
    return this.client.save(this.state, label)
  }

  release(): void {
    if (this.released) {
      return
    }
    this.released = true
    this.commentsOfHandle?.destroy()
    for (const renderer of [...this.renderers, ...this.diffRenderers]) {
      renderer.destroy()
    }
    this.state.handles.delete(this)
    this.client.release(this.state)
  }
}

class Watch extends Listeners<WatchEvents> implements WatchHandle {
  private released = false

  constructor(private readonly client: QuorumClient, private readonly state: WatchState) {
    super()
  }

  get value() { return this.state.value }

  release(): void {
    if (this.released) {
      return
    }
    this.released = true
    this.state.handles.delete(this)
    this.client.release(this.state)
  }
}

/** Events of a document or watch reach every handle still held */
function emitAll<E extends object, K extends keyof E>(
  handles: Set<Listeners<E>>,
  event: K,
  arg: E[K]
): void {
  for (const handle of [...handles]) {
    handle.events.emit(event, arg)
  }
}

function keyOf(namespace: string, id: string): string {
  return `${namespace}\u0000${id}`
}

/** The origin of suggested reverts: neither the server's nor anyone typing */
const REVERT = {}

/** A diff renderer a handle keeps current, until it is destroyed */
class HandleDiffRenderer extends Y.DiffRenderer {
  onDestroy: (() => void) | undefined

  override destroy(): void {
    super.destroy()
    const done = this.onDestroy
    this.onDestroy = undefined
    done?.()
  }
}

/** Whether the content has everything a transaction brought: inserts and deletes alike */
function inContent(content: Y.Doc, tr: Y.Transaction): boolean {
  const inserted = Y.diffIdSet(tr.insertSet, Y.createInsertSetFromStructStore(content.store, false))
  return inserted.isEmpty() &&
    Y.diffIdSet(tr.deleteSet, Y.createDeleteSetFromStructStore(content.store)).isEmpty()
}

/** The Y.Doc of a document's layer */
/** How long after the server's changes the copy on the device is kept */
const KEEP_AFTER = 2000
/** How long after the person's own change: a burst of typing is one write */
const KEEP_OWN_AFTER = 300

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

function layerDoc(state: DocState, layer: Layer): Y.Doc {
  return layer === 'comments' ? state.commentsDoc : layer === 'suggestions' ? state.suggestionsDoc : state.doc
}

/** A fork of the content: it keeps what it deletes, to show it struck */
function newFork(): Y.Doc {
  return new Y.Doc({ gc: false, isSuggestionDoc: true })
}

/** An empty Y.Doc to start a layer again in, under a client id of its own */
// An awareness showing nobody until something shows itself, an editor's
// cursor say: a document open only to be listed sends no presence
function noPresence(awareness: Awareness): Awareness {
  awareness.setLocalState(null)
  // Its check for outdated states runs every few seconds for as long as it
  // lives: under Node it alone would keep a finished worker running
  unref((awareness as unknown as { _checkInterval?: ReturnType<typeof setInterval> })._checkInterval)
  return awareness
}

// Under Node, a timer that does not keep the process running; in a browser, nothing
function unref(timer: ReturnType<typeof setTimeout> | undefined): void {
  (timer as { unref?: () => void } | undefined)?.unref?.()
}

// Local updates by layer, in order
function byLayer(local: LocalUpdate[]): Partial<Record<Layer, Uint8Array[]>> {
  const out: Partial<Record<Layer, Uint8Array[]>> = {}
  for (const { layer, update } of local) {
    (out[layer] ??= []).push(update)
  }
  return out
}

// A copy of a Y.Doc as it is now, which nothing changes
function frozenCopy(doc: Y.Doc): Y.Doc {
  const copy = new Y.Doc({ gc: false })
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc))
  return copy
}

function freshDoc(old: Y.Doc): Y.Doc {
  const doc = new Y.Doc()
  while (doc.clientID === old.clientID) {
    doc.clientID = newClientId()
  }
  return doc
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary)
}

function newClientId(): number {
  return Math.floor(Math.random() * Number.MAX_SAFE_INTEGER)
}

function hasContent(update: Uint8Array): boolean {
  const { structs, ds } = Y.decodeUpdate(update)
  return structs.length > 0 || !ds.isEmpty()
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

function toRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

function reasonOfClose(code: number): ReasonCode {
  if (code === 4401) {
    return 'unauthenticated'
  }
  if (code === 4426) {
    return 'stale-protocol'
  }
  return 'not-allowed'
}
