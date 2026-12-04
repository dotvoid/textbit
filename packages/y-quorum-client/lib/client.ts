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
  Awareness, applyAwarenessUpdate, encodeAwarenessUpdate, removeAwarenessStates
} from '@y/protocols/awareness'
import {
  PROTOCOL_VERSION, CloseCode, ToClient, ToServer, decodeFrame, encodeFrame, isFrame,
  type ActorClaim, type CreateResult, type Frame, type Headers, type Layer, type Limits, type PresenceEntry,
  type Principal, type ReasonCode
} from './protocol'
import {
  writtenIn, type HandedBack, type HandedBackWhy, type PersonStore, type Unsent
} from './local'
import { type Unreviewed } from './attributions'
export * from './clientTypes'
import {
  QuorumError, type Status, type Saving, type Welcome, type Token, type ClientOptions,
  type Refusal, type ClientEvents, type WaitOptions, type OpenOptions, type Client,
  type DocumentHandle, type WatchHandle
} from './clientTypes'
import { Handle, Watch } from './handles'
import {
  Emitter, waiting, runsOf, docsOf, emitAll, keyOf, REVERT, inContent, KEEP_AFTER,
  KEEP_OWN_AFTER, KEEP_OWN_MOST, rowsOf, layerDoc, newFork, noPresence, unref, byLayer,
  frozenCopy, freshDoc, toBase64, newClientId, hasContent, fromBase64, toRecord, reasonOfClose,
  type Fn, type PendingRecord, type Waiter, type Opening, type DocState, type Aside,
  type LayerDocs, type WatchState, type DistributiveOmit
} from './docState'

/**
 * Connects to a y-quorum server. One client per page or process is enough: it
 * carries any number of documents, and reconnects by itself.
 */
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

interface Call {
  resolve: (value: unknown, payload: Uint8Array) => void
  reject: (error: Error) => void
  send: () => void
  sent: boolean
  /** The document it is about, when it is about one: ended with it */
  state?: DocState
}

export class QuorumClient implements Client {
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
  /** `forget` was called: nothing is kept on the device for this client again */
  private signedOut = false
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

  open(
    namespace: string, id: string, { create, ...options }: OpenOptions = {}
  ): Promise<DocumentHandle> {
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
    }
    if (create && !state.everOpened) {
      // Opened again before it was: what to create is not lost
      state.create ??= create
    }
    if (!existing) {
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

  create(
    namespace: string, id: string, type: string, initial?: Record<string, unknown>,
    { ifAbsent, ...options }: WaitOptions & { ifAbsent?: boolean } = {}
  ): Promise<CreateResult> {
    const call = this.nextCall++
    const answered = this.call(call, () => {
      this.send(encodeFrame(ToServer.CREATE, {
        call, namespace, id, type, ...(initial ? { initial } : {}), ...(ifAbsent ? { ifAbsent } : {})
      }))
    }) as Promise<CreateResult>
    // Given up: the server may have made it all the same; `ifAbsent` asks again safely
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

  // One opening for all views of a document: editing if any view is, visible
  // if any is. Views that never said count for nothing; with none left that
  // did, reading and visible, as the server starts.
  setMode(state: DocState): void {
    const modes = [...state.handles].flatMap((handle) => handle.viewMode ?? [])
    if (!modes.length && !state.mode) {
      return
    }
    const mode = modes.some((view) => view.mode === 'editing') ? 'editing' : 'reading'
    const visible = !modes.length || modes.some((view) => view.visible)
    if (state.mode?.mode === mode && state.mode.visible === visible) {
      return
    }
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
      // By its tag too: a socket from another realm, an iframe's or a
      // polyfill's, hands over an ArrayBuffer `instanceof` does not know
      const buffer = Object.prototype.toString.call(data) === '[object ArrayBuffer]'
      if (data instanceof ArrayBuffer || buffer) {
        this.receive(new Uint8Array(data as ArrayBuffer))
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
    if (!this.signedOut) {
      this.kept ??= this.keptFor(who)
    }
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
      state.unsentKeys.push({
        key: row.key, ...(row.kind === 'record' ? { record: row.record.id } : { layer: row.layer })
      })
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
        state.unsentKeys.push({
          key,
          ...(unsent.kind === 'record' ? { record: unsent.record.id } : { layer: unsent.layer })
        })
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

  // Kept a while after the server's changes; soon after the person's own, once
  // they pause, and at the latest a little after the first of them
  private keepSoon(state: DocState, own = false): void {
    if (!this.kept || state.forgotten) {
      return
    }
    state.unkept = true
    if (!own && state.keepTimer) {
      return
    }
    const now = Date.now()
    if (own) {
      state.keepDue ??= now + KEEP_OWN_MOST
    }
    clearTimeout(state.keepTimer)
    const wait = own || state.keepDue !== undefined
      ? Math.max(0, Math.min(KEEP_OWN_AFTER, (state.keepDue ?? now) - now))
      : KEEP_AFTER
    state.keepTimer = setTimeout(() => {
      state.keepTimer = undefined
      this.keepNow(state)
    }, wait)
    unref(state.keepTimer)
  }

  /** Keeps the document's copy now, as it shows: merged with what is kept, or replacing it after a refusal */
  private keepNow(state: DocState): void {
    clearTimeout(state.keepTimer)
    state.keepTimer = undefined
    state.keepDue = undefined
    const kept = this.kept
    // Nothing to keep before the server or a copy said what it is
    if (!kept || state.forgotten || !state.incarnation || state.aside) {
      return
    }
    // Nothing new since the copy was last kept
    if (!state.unkept && !state.replaceCopy && !state.storedWriters.size) {
      return
    }
    state.unkept = false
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
      const gone = rowsOf(state.unsentKeys, record ? { record: record.id ?? '' } : { layer })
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
    this.signedOut = true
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
      ...(state.create ? { create: state.create } : {}),
      layers: {
        comments: toBase64(Y.encodeStateVector(commentsDoc)),
        ...(state.forked ? { suggestions: toBase64(Y.encodeStateVector(suggestionsDoc)) } : {})
      }
    }
    state.createSent = state.create !== undefined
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
    const toCreate = state.kind === 'doc' && state.create !== undefined && !state.createSent
    if (toCreate && refusal.code === 'not-found') {
      // Opened again to be created while the first OPEN, without it, was on its way
      this.sendOpen(state)
      return
    }
    if (state.kind === 'doc' && ['gone', 'not-found', 'not-allowed'].includes(refusal.code)) {
      // Deleted, or no longer theirs to read: nothing of it stays on the device
      // but what they wrote themselves and never got stored, readable
      const why = refusal.code === 'gone' ? 'deleted' : refusal.code === 'not-found' ? 'not-found' : 'no-access'
      const byLayers = Object.entries(byLayer(state.local)) as Array<[Layer, Uint8Array[]]>
      for (const [layer, updates] of byLayers) {
        this.handBack(state, why, layer, updates)
      }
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

