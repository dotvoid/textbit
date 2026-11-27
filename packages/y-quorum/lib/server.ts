// The y-quorum server: documents held by their owners, connections that each
// carry many documents, authentication, namespaces and presence.
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { WebSocketServer, type WebSocket } from 'ws'
import * as Y from '@y/y'
import * as decoding from 'lib0/decoding'
import {
  CloseCode,
  PROTOCOL_VERSION,
  ToClient,
  ToServer,
  decodeFrame,
  encodeFrame,
  isFrame,
  type Headers,
  type Limits,
  type Person,
  type Presence,
  type Principal,
  type PresenceEntry,
  type ReasonCode
} from '@dotvoid/y-quorum-client/protocol'
import {
  COMMENTS,
  actorKey,
  attributionsOf,
  createContent,
  hasRules,
  itemsOf,
  ruleIssues,
  seedComments,
  type CommentAuthor,
  type CommentThread,
  type ObjectField,
  type Path
} from '@dotvoid/y-quorum-client/model'
import { DocumentOwner, viewOf, type Opening, type Peer } from './document'
import type {
  Actor, Authenticated, ContentView, CreateOptions, CreateResult, ErrorContext, Lease, LiveNode, QuorumServer,
  ScopedServer,
  ServerOptions, ServerStats, ServerType,
  TransactResult
} from './types'
import { Measured, busiest } from './stats'
import { WriteBucket, quotaOf } from './quota'
import { reportError } from './errors'
import { presenceOf as shownOf } from './presence'
import { toJSONLine } from './history'
import { nodeToken, openRelay, readNodeToken, type Relay } from './cluster'
import { isReserved } from './reserved'

// Namespaces and ids: safe in any key a host builds from them, and enough for
// UUIDs, prefixed ids and slugs
const NAME = /^[A-Za-z0-9_.:-]{1,128}$/
const NAMES = 'A namespace or id is letters, digits, _ . : or -, at most 128 of them'
function isName(name: unknown): name is string {
  return typeof name === 'string' && NAME.test(name)
}

// What is wrong with an OPEN's header, if anything: it comes from the client as JSON
function openIssue(header: Headers[typeof ToServer.OPEN]): string | undefined {
  if (header.mode !== 'open' && header.mode !== 'watch') {
    return 'mode is open or watch'
  }
  if (!Number.isInteger(header.ref)) {
    return 'ref is a number'
  }
  if (!isName(header.namespace) || !isName(header.id)) {
    return NAMES
  }
  if (header.clientId !== undefined && !Number.isInteger(header.clientId)) {
    return 'clientId is a number'
  }
  const { create } = header
  const object = (value: unknown) => typeof value === 'object' && value !== null && !Array.isArray(value)
  if (create !== undefined && (header.mode !== 'open' || !object(create) ||
    typeof create.type !== 'string' || (create.initial !== undefined && !object(create.initial)))) {
    return 'create is a type and initial JSON, when opening'
  }
  if (header.mode === 'watch' && (!Array.isArray(header.paths) ||
    !header.paths.every((path) => typeof path === 'string' || (Array.isArray(path) && path.every((part) => typeof part === 'string'))))) {
    return 'paths are dot paths or lists of segments'
  }
  return undefined
}

/** Bytes waiting to reach one client before it is let go of, as too slow */
const SLOW_READER = 32 * 1024 * 1024
// The largest frame before HELLO: a HELLO with any sensible token fits
const GREETING_FRAME = 16 * 1024
// Namespaces one connection may follow the presence of
const MAX_FOLLOWING = 100
// Milliseconds between looking up again which nodes hold a followed namespace's documents
const PRESENCE_REFRESH = 3000
// Documents stored at once while a node closes
const UNLOADING_AT_ONCE = 8

/** History entries read from storage at a time, for an export */
const HISTORY_PAGE = 500

const DEFAULT_LIMITS: Limits = { open: 500, watch: 2000, frame: 16 * 1024 * 1024 }

/** A connection's own state */
interface Connection extends Peer {
  socket: WebSocket
  request?: IncomingMessage
  auth?: Authenticated
  openings: Map<number, { owner: DocumentOwner, opening: Opening }>
  following: Set<string>
  /** Presence other nodes gave for a namespace this client follows, by node address */
  presenceElsewhere: Map<string, Map<string, PresenceEntry[]>>
  alive: boolean
  /** Relays to other nodes, by their address, and which openings go through which */
  relays: Map<string, Promise<Relay>>
  /** The node each relay goes to, by address */
  relayHolders: Map<string, string>
  remote: Map<number, Relay>
  /** Another node, by the secret the nodes share: a relay for a client, or a link */
  fromNode?: boolean
  /** Another node speaking for itself: the only one whose NODE_MESSAGE counts */
  link?: boolean
  /** Its HELLO is being checked: what comes meanwhile is not answered */
  greeting?: boolean
  /** Closes it when its authentication runs out */
  expiry?: ReturnType<typeof setTimeout>
  /** OPENs being handled, by ref: frames about that ref wait for them */
  pendingOpen: Map<number, Promise<void>>
  /** Openings under way, by ref, with their mode: counted against the limits */
  opening: Map<number, 'open' | 'watch'>
  /** Its roles in documents others have open, for presence: asked once, until renewed */
  rolesSeen: Map<string, Promise<string[] | null>>
  /** Presence sent in order */
  presenceSent: Promise<void>
}

/**
 * Makes a y-quorum server. Start it with `listen`, or `attach` it to an HTTP server of your
 * own; `close` it when done.
 */
export function createServer(given: ServerOptions): QuorumServer {
  // The store's appends are timed and counted, for stats()
  const measured = new Measured()
  const options: ServerOptions = { ...given, storage: measured.wrap(given.storage) }
  const types = new Map<string, ServerType>(options.types.map((type) => [type.name, type]))
  const limits: Limits = { ...DEFAULT_LIMITS, ...options.limits }
  const tlsForNodes = options.nodeTls ? { tls: options.nodeTls } : {}
  const owners = new Map<string, Promise<DocumentOwner | undefined>>()
  // Documents being loaded for an opening: counted against maxDocuments
  let loading = 0
  // Documents loaded, by key, to count without waiting: those no longer in `owners` are gone
  const loaded = new Map<string, DocumentOwner>()
  // A document no longer here
  function forget(key: string) {
    owners.delete(key)
    loaded.delete(key)
  }

  // A host's answer within authTimeout, or an error, as if it had thrown: an
  // identity provider that hangs does not hold connections for good
  function inTime<T>(answer: Promise<T> | T, what: string): Promise<T> {
    const most = options.authTimeout ?? 10_000
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`y-quorum: ${what} did not answer within ${most} ms`)), most)
    })
    return Promise.race([Promise.resolve(answer), late]).finally(() => clearTimeout(timer))
  }
  // Documents being stored as they go: loaded again only once that is done
  const unloads = new Map<string, Promise<void>>()
  const unloading = new Map<string, ReturnType<typeof setTimeout>>()
  const connections = new Set<Connection>()
  const presenceTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const keyOf = (namespace: string, id: string) => `${namespace}\u0000${id}`
  const report = (error: unknown, context: ErrorContext) => reportError(options, error, context)
  let sockets: WebSocketServer | undefined
  // HELLOs whose token is being checked
  let greetings = 0
  let http: HttpServer | undefined
  // More than one node: documents held by lease, renewed while they are here
  // More than one node only on a store that keeps leases and refuses stale writes:
  // otherwise two nodes could write one document, and nothing would say so
  if (options.node && (!options.storage.lease || !options.storage.heartbeat ||
    options.storage.fencing !== true)) {
    throw new Error('y-quorum: a node needs a storage with leases that refuses stale writes ' +
      '(lease, heartbeat and fencing: true), such as sqlite or postgres')
  }
  const node = options.node
  if (node && !options.nodeSecret) {
    throw new Error('y-quorum: a node needs `nodeSecret`, the secret the nodes share')
  }
  const ttl = options.leaseTtl ?? 5000
  // This start of the node: a restarted node is another instance, and takes its documents back
  const instance = randomUUID()
  const self = (): LiveNode => ({ id: node!.id, address: node!.address, instance })
  // Documents held here, kept alive by the node's heartbeat
  const held = new Map<string, DocumentOwner>()
  // The epoch of a lease just taken here, for the owner loaded under it
  const taken = new Map<string, number>()

  // ---- Documents ------------------------------------------------------------

  /** The owner of a document, loading it when needed; nothing when it does not exist */
  function ownerOf(namespace: string, id: string): Promise<DocumentOwner | undefined> {
    const key = keyOf(namespace, id)
    clearTimeout(unloading.get(key))
    unloading.delete(key)
    let owner = owners.get(key)
    if (!owner) {
      owner = load(namespace, id)
      owners.set(key, owner)
      owner.then((loaded) => {
        if (!loaded) {
          forget(key)
        }
      }, () => forget(key))
    }
    return owner
  }

  async function load(namespace: string, id: string): Promise<DocumentOwner | undefined> {
    await unloads.get(keyOf(namespace, id))
    // The storage holds the documents: nothing is made from JSON kept elsewhere
    const stored = await options.storage.load(namespace, id)
    if (!stored) {
      return undefined
    }
    const type = types.get(stored.meta.type)
    if (!type) {
      throw new Error(`y-quorum: ${namespace}/${id} is of type ${stored.meta.type}, which this server does not know`)
    }
    const owner = new DocumentOwner(namespace, id, type, stored, options.storage, options, changed)
    loaded.set(keyOf(namespace, id), owner)
    // Let go of, here: passed to another node, or not stored as it should
    // have been. Whoever comes back loads it afresh.
    const key = keyOf(namespace, id)
    owner.onLost = () => {
      held.delete(key)
      void owners.get(key)?.then((current) => {
        if (current === owner) {
          forget(key)
        }
      })
    }
    if (node) {
      // Fenced from the first write, before the first renewal says the epoch
      owner.epoch = taken.get(key)
      taken.delete(key)
      hold(owner)
    }
    await owner.recover()
    return owner
  }

  async function create(
    namespace: string,
    id: string,
    typeName: string,
    initial: Record<string, unknown> = {},
    comments: CommentThread[] = [],
    { actor, ifAbsent = false }: CreateOptions = {},
    /** Whether the caller may write the document as it would be */
    may?: (content: Y.Node) => boolean
  ): Promise<CreateResult> {
    const invalid = (reason: string) => ({ ok: false as const, code: 'invalid' as const, reason })
    if (actor && isReserved(actor.principal)) {
      return {
        ok: false, code: 'not-allowed',
        reason: `service:${actor.principal.id} is the server's own; create with another actor`
      }
    }
    const type = types.get(typeName)
    if (!type) {
      return invalid(`No type ${typeName}`)
    }
    if (!isName(namespace) || !isName(id)) {
      return invalid(`${NAMES}; not ${JSON.stringify(namespace)} and ${JSON.stringify(id)}`)
    }
    const doc = new Y.Doc()
    // JSON that does not fit the type is refused, nothing written
    try {
      createContent(doc.get('content'), type.content, initial)
    } catch (error) {
      return invalid(error instanceof Error ? error.message.replace(/^y-quorum: /, '') : String(error))
    }
    // And the rules its fields carry
    const broken = hasRules(type.content) ? await ruleIssues(doc.get('content'), type.content) : []
    if (broken.length) {
      return invalid(broken.map(({ message }) => message).join('; '))
    }
    if (may && !may(doc.get('content'))) {
      return { ok: false, code: 'not-allowed', reason: `Not allowed to create ${typeName} here` }
    }
    // Comments are a Y.Doc of their own beside the content
    const commentsDoc = new Y.Doc()
    if (type.comments && comments.length) {
      seedComments(commentsDoc.get(COMMENTS), comments)
    }
    const createdAt = Date.now()
    // With history, the first content is attributed to whoever made the
    // document, or to the system
    const by = actor?.principal ?? { kind: 'service' as const, id: 'system', name: 'System' }
    const history = type.history
      ? (() => {
          const ids = Y.createContentIdsFromDoc(doc, false)
          const change = {
            by: actorKey(by), at: createdAt,
            ...(actor?.onBehalfOf ? { onBehalfOf: actorKey(actor.onBehalfOf) } : {})
          }
          return { attributions: { content: Y.encodeContentMap(attributionsOf(ids.inserts, ids.deletes, change)) } }
        })()
      : {}
    const incarnation = randomUUID()
    const created = await options.storage.create(namespace, id, { type: typeName, incarnation, createdAt }, {
      states: {
        content: Y.encodeStateAsUpdate(doc),
        comments: Y.encodeStateAsUpdate(commentsDoc),
        // The suggestions start as a fork of the content
        ...(type.suggestions ? { suggestions: Y.encodeStateAsUpdate(doc) } : {})
      },
      ...history
    })
    if (created === 'deleted') {
      return { ok: false, code: 'exists', reason: `${namespace}/${id} was deleted; an id is not used again` }
    }
    if (created === 'exists') {
      // Tried again, say: the one there is the answer when it is of this type
      const there = ifAbsent ? await options.storage.load(namespace, id) : undefined
      if (there?.meta.type === typeName) {
        const seq = there.entries.at(-1)?.seq ?? there.checkpoint?.seq ?? 0
        return { ok: true, seq, incarnation: there.meta.incarnation, existed: true }
      }
      return { ok: false, code: 'exists', reason: `${namespace}/${id} exists` }
    }
    // Names only in the register: whoever made it, and the comments' authors
    const people: Record<string, Person> = {}
    const behalf = actor?.onBehalfOf ? [actor.onBehalfOf] : []
    for (const who of [by, ...behalf, ...authorsOf(type.comments ? comments : [])]) {
      people[actorKey(who)] = { kind: who.kind, id: who.id, name: who.name }
    }
    await options.storage.addPeople(namespace, id, people)
    // With history, the first version is the document as it was made: going
    // back through time starts there
    if (type.history) {
      await options.storage.addVersion(namespace, id, {
        id: randomUUID(), seq: 0, at: createdAt, kind: 'created', label: 'Created', by: actorKey(by)
      }, Y.encodeStateAsUpdate(doc), undefined)
    }
    return { ok: true, seq: 0, incarnation }
  }

  // Something changed about who has a document open: presence, and maybe unload
  function changed(owner: DocumentOwner) {
    schedulePresence(owner.namespace)
    if (owner.isIdle) {
      const key = keyOf(owner.namespace, owner.id)
      clearTimeout(unloading.get(key))
      unloading.set(key, setTimeout(() => {
        unloading.delete(key)
        if (owner.isIdle && owners.get(key)) {
          forget(key)
          unloadOwner(key, owner)
        }
      }, options.idle ?? 5000))
    }
  }

  // The history as JSON Lines, a page at a time, so a long one is never held whole
  async function* exportLines(namespace: string, id: string): AsyncGenerator<string> {
    // Loading folds what a stopped process left in the log; what is being
    // folded now goes into the chain first
    const owner = await localOwner(namespace, id)
    await owner?.sealHistory()
    if (owner) {
      changed(owner)
    }
    let from = 0
    for (;;) {
      const page = await options.storage.history(namespace, id, from, HISTORY_PAGE)
      for (const entry of page) {
        yield toJSONLine(entry)
      }
      if (page.length < HISTORY_PAGE) {
        return
      }
      from = page[page.length - 1].seq
    }
  }

  // Room for one more loaded document: those nobody has open, waiting to be
  // let go, go now when there is none
  async function roomForOne(): Promise<boolean> {
    const most = options.maxDocuments ?? 10_000
    // Loads under way, this one among them, take their place
    const full = () => owners.size + loading > most
    for (const key of [...unloading.keys()]) {
      if (!full()) {
        break
      }
      const owner = await owners.get(key)
      if (owner?.isIdle && owners.get(key) && unloading.has(key)) {
        clearTimeout(unloading.get(key))
        unloading.delete(key)
        forget(key)
        await unloadOwner(key, owner)
      }
    }
    return !full()
  }

  // Stores a document as it goes; whoever loads it again waits for that
  function unloadOwner(key: string, owner: DocumentOwner): Promise<void> {
    const done = owner.unload().then(() => letGo(owner), (error: unknown) => {
      report(error, { during: 'unload', namespace: owner.namespace, id: owner.id })
      // What the storage holds stays; the document is let go all the same
      letGo(owner)
    })
    unloads.set(key, done)
    void done.then(() => {
      if (unloads.get(key) === done) {
        unloads.delete(key)
      }
    })
    return done
  }

  // ---- More than one node -------------------------------------------------

  /** Where a document is held: here, or by the lease of another node */
  async function place(namespace: string, id: string): Promise<'here' | Lease> {
    const lease = await options.storage.lease!(namespace, id, self(), ttl)
    if (lease.holder !== node!.id) {
      return lease
    }
    taken.set(keyOf(namespace, id), lease.epoch)
    return 'here'
  }

  // A document loaded here: held by its lease, kept alive by the node's heartbeat
  function hold(owner: DocumentOwner) {
    const key = keyOf(owner.namespace, owner.id)
    held.set(key, owner)
    if (owner.epoch !== undefined) {
      return
    }
    // Loaded without the epoch of the lease it was placed under: take it now
    void options.storage.lease!(owner.namespace, owner.id, self(), ttl).then((lease) => {
      if (lease.holder === node!.id) {
        owner.epoch = lease.epoch
      } else {
        owner.giveUp()
      }
    }, (error: unknown) => {
      leaseFailed(owner, error, 'take-lease')
      owner.giveUp()
    })
  }

  // One heartbeat a round keeps the node alive, and with it every lease it
  // holds; it says which documents the node lost meanwhile
  // When the heartbeat under way was sent; one hanging longer than a lease does not hold up the next
  let beating: number | undefined
  // When the last heartbeat that got through was sent, by the monotonic clock
  let lastBeat = performance.now()
  // Cut off from the store: documents let go, openings refused, not ready
  let steppedDown = false
  async function heartbeat() {
    const sent = performance.now()
    if (!node || (beating !== undefined && sent - beating < ttl)) {
      return
    }
    beating = sent
    try {
      const owners = [...held.values()].filter((owner) => owner.epoch !== undefined)
      const lost = await options.storage.heartbeat!(self(), ttl, owners.map((owner) =>
        ({ namespace: owner.namespace, id: owner.id, epoch: owner.epoch! })))
      lastBeat = Math.max(lastBeat, sent)
      steppedDown = false
      for (const { namespace, id } of lost) {
        const owner = held.get(keyOf(namespace, id))
        if (owner) {
          await lost1(owner)
        }
      }
    } catch (error) {
      // One heartbeat failing is not yet the leases lost: the next may get through
      report(error, { during: 'heartbeat' })
    } finally {
      if (beating === sent) {
        beating = undefined
      }
    }
  }

  // A document this node no longer holds: taken by another, or deleted, which ends its lease
  async function lost1(owner: DocumentOwner) {
    if (!(await options.storage.load(owner.namespace, owner.id))) {
      owner.closeAll('gone', 'The document was deleted')
    }
    owner.giveUp()
  }

  // No heartbeat through for a whole lease: other nodes may take this one's
  // documents any moment. It lets them go first, so its clients go elsewhere,
  // and takes no more until the store answers again.
  function stepDown() {
    steppedDown = true
    report(new Error(`y-quorum: node ${node!.id} has not reached its store for ${ttl} ms; ` +
      'its documents are let go until it does'), { during: 'step-down' })
    for (const owner of [...held.values()]) {
      owner.giveUp()
    }
  }

  function beat() {
    if (!steppedDown && performance.now() - lastBeat > ttl) {
      stepDown()
    }
    void heartbeat()
  }

  const beats = node ? setInterval(beat, Math.max(50, ttl / 3)) : undefined
  beats?.unref?.()

  function leaseFailed(owner: DocumentOwner, error: unknown, during: string) {
    report(error, { during, namespace: owner.namespace, id: owner.id })
  }

  function letGo(owner: DocumentOwner) {
    const key = keyOf(owner.namespace, owner.id)
    held.delete(key)
    if (node && !owner.isLost) {
      void options.storage.releaseLease?.(owner.namespace, owner.id, node.id)
        ?.catch((error: unknown) => leaseFailed(owner, error, 'release-lease'))
    }
  }

  /**
   * Passes an opening on to the node holding the document. A node that does
   * not answer is waited for until its lease runs out, and the document then
   * taken here.
   */
  async function forward(connection: Connection, header: Headers[typeof ToServer.OPEN], vector: Uint8Array, lease: Lease) {
    let current: 'here' | Lease = lease
    while (current !== 'here') {
      const relay = await relayTo(connection, current).catch(() => undefined)
      if (!connections.has(connection)) {
        return // the client left meanwhile; its relays are closed as they come
      }
      if (relay) {
        connection.remote.set(header.ref, relay)
        relay.send(encodeFrame(ToServer.OPEN, header, vector))
        return
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(1000, Math.max(20, current === 'here' ? 0 : current.until - Date.now()))))
      current = await place(header.namespace, header.id)
    }
    await open(connection, header, vector)
  }

  // For code in this process: a document is worked on where it is held. With
  // more than one node, held here or taken here, else it is another node's to serve.
  async function localOwner(namespace: string, id: string): Promise<DocumentOwner | undefined> {
    if (node) {
      const where = await place(namespace, id)
      if (where !== 'here') {
        throw new Error(`y-quorum: ${namespace}/${id} is held by the node at ${where.address}; work on it there`)
      }
    }
    return ownerOf(namespace, id)
  }

  // One relay per connection and node: everything it opens there goes through it
  function relayTo(connection: Connection, { holder, address }: Pick<Lease, 'holder' | 'address'>): Promise<Relay> {
    let relay = connection.relays.get(address)
    if (!relay) {
      relay = openRelay(address, options.nodeSecret ?? '', connection.auth!, (frame) => {
        if (frameType(frame) === ToClient.PRESENCE) {
          presenceFrom(connection, address, frame)
        } else {
          connection.send(frame)
        }
      }, () => {
        connection.relays.delete(address)
        connection.relayHolders.delete(address)
        // The other node is gone: the client reconnects and finds its documents anew
        connection.drop?.()
      }, { from: node!.id, to: holder, ...tlsForNodes })
      connection.relays.set(address, relay)
      connection.relayHolders.set(address, holder)
      relay.then((open) => {
        // Made after the client left: nothing else would close it
        if (!connections.has(connection)) {
          open.close()
        }
      }, () => connection.relays.delete(address))
    }
    return relay
  }

  // A frame that failed is answered all the same, or the client would wait for
  // good: a call with a failed result, a write or a record by letting the
  // client go, to come back and send it again
  function answerFailure(connection: Connection, bytes: Uint8Array) {
    const frame = decodeFrame(bytes)
    const header = frame?.header as { call?: unknown, ref?: unknown, seq?: unknown } | undefined
    if (typeof header?.call === 'number') {
      connection.send(encodeFrame(ToClient.RESULT, {
        call: header.call, ok: false, code: 'unavailable', reason: 'It could not be done now; try again'
      }))
    } else if (typeof header?.ref === 'number' && typeof header.seq === 'number') {
      connection.drop?.()
    }
  }

  // ---- Presence in namespaces ---------------------------------------------

  const presenceOf = (principal: Principal): Presence => shownOf(principal, options)

  function presenceIn(namespace: string): Array<{ entry: PresenceEntry, owner: DocumentOwner }> {
    const entries: Array<{ entry: PresenceEntry, owner: DocumentOwner }> = []
    for (const connection of connections) {
      for (const { owner, opening } of connection.openings.values()) {
        if (owner.namespace === namespace && opening.mode === 'open') {
          const { mode, visible } = opening.presence
          entries.push({ owner, entry: { principal: presenceOf(connection.principal), namespace, id: owner.id, mode, visible } })
        }
      }
    }
    return entries
  }

  // Whether a follower may see that a document is open: only one it may read,
  // as `authorize` and the policy say, so presence names no document hidden from it
  async function mayRead(connection: Connection, owner: DocumentOwner): Promise<boolean> {
    const key = `${owner.namespace}\u0000${owner.id}`
    let roles = connection.rolesSeen.get(key)
    if (!roles) {
      roles = rolesOf(owner, { principal: connection.principal }).catch((error: unknown) => {
        report(error, { during: 'authorize', namespace: owner.namespace, id: owner.id })
        return null
      })
      connection.rolesSeen.set(key, roles)
    }
    const held = await roles
    return held !== null && owner.capabilitiesFor({ principal: connection.principal }, held).read
  }

  // What one follower is told of a namespace, in order with what it was told before
  function sendPresence(connection: Connection, namespace: string) {
    connection.presenceSent = connection.presenceSent.then(async () => {
      const seen: PresenceEntry[] = []
      for (const { entry, owner } of presenceIn(namespace)) {
        if (await mayRead(connection, owner)) {
          seen.push(entry)
        }
      }
      // What the nodes holding its other documents said, each filtered for this client there
      for (const entries of connection.presenceElsewhere.get(namespace)?.values() ?? []) {
        seen.push(...entries)
      }
      if (connection.following.has(namespace)) {
        connection.send(encodeFrame(ToClient.PRESENCE, { namespace, entries: seen }))
      }
    })
  }

  function schedulePresence(namespace: string) {
    if (presenceTimers.has(namespace)) {
      return
    }
    presenceTimers.set(namespace, setTimeout(() => {
      presenceTimers.delete(namespace)
      for (const connection of connections) {
        if (connection.following.has(namespace)) {
          sendPresence(connection, namespace)
        }
      }
    }, 50))
  }

  // ---- Quotas ---------------------------------------------------------------

  const buckets = new Map<string, WriteBucket>()
  function writesOf(namespace: string): WriteBucket {
    let bucket = buckets.get(namespace)
    if (!bucket) {
      // Full ones are forgotten now and then, so quiet namespaces cost nothing
      if (buckets.size > 1000) {
        for (const [name, idle] of buckets) {
          if (idle.idle) {
            buckets.delete(name)
          }
        }
      }
      bucket = new WriteBucket(quotaOf(options, namespace).writesPerSecond)
      buckets.set(namespace, bucket)
    }
    return bucket
  }

  // A namespace's documents open here, counted only as far as `most`. Those
  // loaded that nobody has open are let go to make room anyway: they do not count.
  function openIn(namespace: string, most: number): number {
    if (owners.size < most) {
      return owners.size
    }
    const prefix = `${namespace}\u0000`
    let count = 0
    for (const [key, owner] of loaded) {
      if (key.startsWith(prefix) && !owner.isIdle && ++count >= most) {
        break
      }
    }
    return count
  }

  // ---- Connections --------------------------------------------------------

  function connect(socket: WebSocket, request?: IncomingMessage): Connection {
    const connection: Connection = {
      id: randomUUID(),
      socket,
      request,
      principal: { kind: 'person', id: '', name: '' },
      agents: false,
      openings: new Map(),
      following: new Set(),
      presenceElsewhere: new Map(),
      rolesSeen: new Map(),
      opening: new Map(),
      pendingOpen: new Map(),
      presenceSent: Promise.resolve(),
      alive: true,
      relays: new Map(),
      relayHolders: new Map(),
      remote: new Map(),
      // 1012: the service restarts; the client comes back
      drop: () => socket.close(1012, 'Come back: the document moved'),
      ended: (opening) => {
        if (connection.openings.get(opening.ref)?.opening === opening) {
          connection.openings.delete(opening.ref)
        }
      },
      send: (frame) => {
        if (socket.readyState !== socket.OPEN) {
          return
        }
        // A client that stops reading would grow the server's memory for
        // good: let go of it, and it comes back for what it missed
        if (socket.bufferedAmount > SLOW_READER) {
          socket.close(1013, 'Too far behind: come back')
          return
        }
        socket.send(frame)
      }
    }
    socket.binaryType = 'arraybuffer'
    socket.on('message', (data: ArrayBuffer | Buffer) => {
      const bytes = isArrayBuffer(data)
        ? new Uint8Array(data as ArrayBuffer)
        : new Uint8Array((data as Buffer).buffer, (data as Buffer).byteOffset, data.byteLength)
      connection.alive = true
      // Until it says who it is, a socket gets no further than a HELLO needs
      if (!connection.auth && bytes.length > GREETING_FRAME) {
        refuse(connection, 'over-limit', 'Frame too large before HELLO', CloseCode.UNAUTHENTICATED)
        return
      }
      if (bytes.length > limits.frame) {
        refuse(connection, 'over-limit', 'Frame too large')
        return
      }
      void receive(connection, bytes).catch((error: unknown) => {
        report(error, { during: 'frame' })
        answerFailure(connection, bytes)
      })
    })
    // A frame over the limit, or one that is not WebSocket at all: the socket
    // reports it as an error and closes. Without a listener the error would
    // end the whole process, for everyone, on one client's frame.
    socket.on('error', (error: Error) => {
      report(error, { during: 'socket' })
    })
    socket.on('close', () => {
      clearTimeout(connection.expiry)
      connections.delete(connection)
      for (const relay of connection.relays.values()) {
        void relay.then((open) => open.close(), () => undefined)
      }
      for (const { owner, opening } of connection.openings.values()) {
        owner.close(opening)
      }
      connection.openings.clear()
    })
    connections.add(connection)
    // A socket says who it is soon, or goes: one that never does would hold a
    // connection for good, as cheaply as anyone can open one
    const hello = setTimeout(() => {
      if (!connection.auth && !connection.greeting && connections.has(connection)) {
        refuse(connection, 'unauthenticated', 'Say HELLO first', CloseCode.UNAUTHENTICATED)
      }
    }, options.helloTimeout ?? 10_000)
    hello.unref?.()
    socket.once('close', () => clearTimeout(hello))
    return connection
  }

  function refuse(connection: Connection, code: ReasonCode, reason: string, close?: number) {
    connection.send(encodeFrame(ToClient.REFUSED, { code, reason }))
    if (close !== undefined) {
      connection.socket.close(close, reason)
    }
  }

  async function receive(connection: Connection, bytes: Uint8Array) {
    const frame = decodeFrame(bytes)
    if (!frame) {
      return
    }
    if (isFrame(frame, ToServer.HELLO)) {
      await hello(connection, frame.header)
      return
    }
    if (!connection.auth) {
      // A ping sent while the token is checked is not a frame before HELLO
      if (!connection.greeting) {
        refuse(connection, 'unauthenticated', 'Say HELLO first', CloseCode.UNAUTHENTICATED)
      }
      return
    }
    // A link is the other node speaking for itself: it passes on host messages
    // and nothing more. Its token speaks for every namespace; a relay's, for one client.
    if (connection.link && frame.type !== ToServer.NODE_MESSAGE && frame.type !== ToServer.PING) {
      refuse(connection, 'not-allowed', 'A link between nodes sends node messages only')
      return
    }
    // A frame about a document whose OPEN is still being handled waits for it,
    // or it would find nothing and go unanswered. Only that document's frames
    // wait: a slow open holds up none of the connection's others.
    const ref = (frame.header as { ref?: unknown }).ref
    const pendingOpen = typeof ref === 'number' && frame.type !== ToServer.OPEN
      ? connection.pendingOpen.get(ref)
      : undefined
    if (pendingOpen) {
      await pendingOpen
    }
    // A document held by another node: its frames go there as they are, but
    // a frame only a node may send
    const relayed = typeof ref === 'number' && frame.type !== ToServer.OPEN &&
      frame.type !== ToServer.NODE_MESSAGE
    const relay = relayed ? connection.remote.get(ref) : undefined
    if (relay) {
      relay.send(bytes)
      if (frame.type === ToServer.CLOSE) {
        connection.remote.delete(ref as number)
      }
      return
    }
    if (isFrame(frame, ToServer.PING)) {
      connection.send(encodeFrame(ToClient.PONG, {}))
    } else if (isFrame(frame, ToServer.TOKEN)) {
      await renew(connection, frame.header.token)
    } else if (isFrame(frame, ToServer.OPEN)) {
      const opening = open(connection, frame.header, frame.payload)
      const pending = opening.catch(() => undefined)
      connection.pendingOpen.set(frame.header.ref, pending)
      try {
        await opening
      } finally {
        if (connection.pendingOpen.get(frame.header.ref) === pending) {
          connection.pendingOpen.delete(frame.header.ref)
        }
      }
    } else if (isFrame(frame, ToServer.CLOSE)) {
      const held = connection.openings.get(frame.header.ref)
      connection.openings.delete(frame.header.ref)
      held?.owner.close(held.opening)
    } else if (isFrame(frame, ToServer.UPDATE)) {
      const held = connection.openings.get(frame.header.ref)
      if (held?.opening.mode === 'open') {
        // A namespace writing faster than its quota waits its turn, in order
        const turn = writesOf(held.owner.namespace).take()
        if (turn) {
          await turn
          if (connection.openings.get(frame.header.ref) !== held) {
            return
          }
        }
        await held.owner.update(held.opening, frame.header, frame.payload)
      }
    } else if (isFrame(frame, ToServer.AWARENESS)) {
      const held = connection.openings.get(frame.header.ref)
      if (held?.opening.mode === 'open') {
        held.owner.awarenessFrom(held.opening, frame.payload)
      }
    } else if (isFrame(frame, ToServer.RECORD)) {
      const held = connection.openings.get(frame.header.ref)
      if (held) {
        await held.owner.record(held.opening, frame.header)
      }
    } else if (isFrame(frame, ToServer.SAVE)) {
      const held = connection.openings.get(frame.header.ref)
      held?.owner.save(held.opening, frame.header, frame.payload)
    } else if (isFrame(frame, ToServer.VERSION)) {
      const held = connection.openings.get(frame.header.ref)
      await held?.owner.version(held.opening, frame.header)
    } else if (isFrame(frame, ToServer.RESTORE)) {
      const held = connection.openings.get(frame.header.ref)
      await held?.owner.restore(held.opening, frame.header)
      if (held) {
        changed(held.owner)
      }
    } else if (isFrame(frame, ToServer.REVIEW)) {
      const held = connection.openings.get(frame.header.ref)
      await held?.owner.review(held.opening, frame.header)
    } else if (isFrame(frame, ToServer.UNREVIEWED)) {
      const held = connection.openings.get(frame.header.ref)
      if (held) {
        connection.send(encodeFrame(ToClient.RESULT, { call: frame.header.call, ok: true, value: held.owner.unreviewed() }))
      }
    } else if (isFrame(frame, ToServer.MODE)) {
      const held = connection.openings.get(frame.header.ref)
      held?.owner.setMode(held.opening, frame.header.mode, frame.header.visible)
    } else if (isFrame(frame, ToServer.PRESENCE)) {
      follow(connection, frame.header)
    } else if (isFrame(frame, ToServer.RPC)) {
      await call(connection, frame.header)
    } else if (isFrame(frame, ToServer.CREATE)) {
      await createFor(connection, frame.header)
    } else if (isFrame(frame, ToServer.NODE_MESSAGE) && connection.link) {
      const { namespace, id, message } = frame.header
      void owners.get(keyOf(namespace, id))?.then((owner) => owner?.message(message))
    }
  }

  // Links to other nodes for what the server itself sends them, by address
  const nodeLinks = new Map<string, Promise<Relay>>()

  function linkTo({ holder, address }: Lease): Promise<Relay> {
    let link = nodeLinks.get(address)
    if (!link) {
      const self: Principal = { kind: 'service', id: `node:${node!.id}`, name: `Node ${node!.id}` }
      const auth = { principal: self, namespaces: '*' as const, agents: false }
      link = openRelay(address, options.nodeSecret!, auth,
        () => undefined, () => nodeLinks.delete(address),
        { from: node!.id, to: holder, link: true, ...tlsForNodes })
      nodeLinks.set(address, link)
      link.catch(() => nodeLinks.delete(address))
    }
    return link
  }

  /** A host's message: to those with the document open here, or on the node holding it */
  async function sendMessage(namespace: string, id: string, message: unknown) {
    const here = owners.get(keyOf(namespace, id))
    if (here) {
      (await here)?.message(message)
      return
    }
    const lease = node && options.nodeSecret
      ? await options.storage.leaseOf?.(namespace, id)
      : undefined
    // Nobody holds it: nobody has it open
    if (!lease || lease.holder === node!.id || lease.until <= Date.now()) {
      return
    }
    const frame = encodeFrame(ToServer.NODE_MESSAGE, { namespace, id, message })
    ;(await linkTo(lease)).send(frame)
  }

  async function hello(connection: Connection, header: Headers[typeof ToServer.HELLO]) {
    if (header.protocol !== PROTOCOL_VERSION) {
      refuse(connection, 'stale-protocol', `This server speaks protocol ${PROTOCOL_VERSION}; reload`, CloseCode.STALE_PROTOCOL)
      return
    }
    // Once only: a fresh token comes as TOKEN, and is for the same principal
    if (connection.auth || connection.greeting) {
      refuse(connection, 'unauthenticated', 'Already said HELLO; renew with TOKEN',
        CloseCode.PRINCIPAL_CHANGED)
      return
    }
    // Tokens being checked at once are limited: past it, come back later
    if (greetings >= (options.maxGreetings ?? 200)) {
      refuse(connection, 'unavailable', 'Too many connections saying hello; try again',
        CloseCode.TRY_AGAIN)
      return
    }
    // Another node speaking for a client is who it says, by the secret they share
    const fromNode = readNodeToken(options.nodeSecret, header.token, node?.id)
    let auth: Authenticated | null
    connection.greeting = true
    greetings++
    try {
      auth = fromNode?.auth ?? await inTime(options.authenticate(header.token, connection.request), 'authenticate')
    } catch (error) {
      // Not refused, only not checked: the client tries again
      report(error, { during: 'authenticate' })
      refuse(connection, 'unavailable', 'The token could not be checked; try again', CloseCode.TRY_AGAIN)
      return
    } finally {
      connection.greeting = false
      greetings--
    }
    if (!auth || expired(auth)) {
      refuse(connection, 'unauthenticated', 'The token was refused', CloseCode.UNAUTHENTICATED)
      return
    }
    // The server's own names are its own: a client is never one
    if (!fromNode && isReserved(auth.principal)) {
      report(new Error(`authenticate gave service:${auth.principal.id}, a principal the server keeps for itself`),
        { during: 'authenticate' })
      refuse(connection, 'unauthenticated', 'The token was refused', CloseCode.UNAUTHENTICATED)
      return
    }
    connection.fromNode = Boolean(fromNode)
    connection.link = fromNode?.link === true
    // A relay's writes are logged with the node that passed them on
    connection.via = fromNode && !fromNode.link ? fromNode.from : undefined
    connection.auth = auth
    connection.principal = auth.principal
    connection.agents = auth.agents ?? auth.principal.kind === 'person'
    expireAt(connection, auth)
    connection.send(encodeFrame(ToClient.WELCOME, { protocol: PROTOCOL_VERSION, principal: auth.principal, namespaces: auth.namespaces, limits }))
  }

  // A fresh token: the same principal, maybe other rights
  async function renew(connection: Connection, token: string) {
    // A relay renews with a node's token, as it began with one
    const claim = readNodeToken(options.nodeSecret, token, node?.id)
    // A node's token renews a node's connection only, and a client's a client's
    if (Boolean(claim) !== Boolean(connection.fromNode) || (claim && claim.link !== connection.link)) {
      refuse(connection, 'unauthenticated', 'The token was refused', CloseCode.UNAUTHENTICATED)
      return
    }
    let auth: Authenticated | null
    try {
      auth = claim?.auth ?? await inTime(options.authenticate(token, connection.request), 'authenticate')
    } catch (error) {
      // Not checked: the connection goes on as it was, and the client may renew again
      report(error, { during: 'authenticate' })
      refuse(connection, 'unavailable', 'The token could not be checked; try again')
      return
    }
    const same = auth && auth.principal.id === connection.principal.id &&
      auth.principal.kind === connection.principal.kind
    if (!auth || !same || expired(auth)) {
      refuse(connection, 'unauthenticated', auth && !same ? 'The token is for someone else' : 'The token was refused',
        auth && !same ? CloseCode.PRINCIPAL_CHANGED : CloseCode.UNAUTHENTICATED)
      return
    }
    connection.auth = auth
    connection.principal = auth.principal
    connection.agents = auth.agents ?? auth.principal.kind === 'person'
    connection.rolesSeen.clear()
    expireAt(connection, auth)
    for (const [ref, { owner, opening }] of connection.openings) {
      if (!mayEnter(auth, owner.namespace)) {
        connection.openings.delete(ref)
        owner.close(opening)
        connection.send(encodeFrame(ToClient.CLOSED, { ref, code: 'not-allowed', reason: 'No longer allowed here' }))
        continue
      }
      // Roles may have changed with the token: each document is asked again
      await recheck(connection, ref, owner, opening)
    }
    // Relays to other nodes speak with the new authentication from now on
    if (options.nodeSecret) {
      for (const [address, relay] of connection.relays) {
        const to = connection.relayHolders.get(address) ?? ''
        const renewed = encodeFrame(ToServer.TOKEN, {
          token: nodeToken(options.nodeSecret, auth, { from: node?.id ?? '', to })
        })
        void relay.then((open) => open.send(renewed), () => undefined)
      }
    }
  }

  // Asks `authorize` again for one opening; closes it when it may no longer read
  async function recheck(connection: Connection, ref: number, owner: DocumentOwner, opening: Opening) {
    let roles: string[] | null
    try {
      roles = options.authorize
        ? await inTime(options.authorize({
          principal: connection.principal, namespace: owner.namespace, id: owner.id, type: owner.type.name
        }), 'authorize')
        : ['editor']
    } catch (error) {
      // Not answered: the opening goes on as it was
      report(error, { during: 'authorize', namespace: owner.namespace, id: owner.id })
      return
    }
    if (connection.openings.get(ref)?.opening !== opening) {
      return
    }
    if (!roles || !owner.reauthorize(opening, roles)) {
      connection.openings.delete(ref)
      owner.close(opening)
      const reason = 'No longer allowed to read this document'
      connection.send(encodeFrame(ToClient.CLOSED, { ref, code: 'not-allowed', reason }))
      changed(owner)
    }
  }

  function expired(auth: Authenticated) {
    return auth.expiresAt !== undefined && auth.expiresAt <= Date.now()
  }

  // A client's authentication runs out: it is closed, and comes back with a new token
  function expireAt(connection: Connection, auth: Authenticated) {
    clearTimeout(connection.expiry)
    connection.expiry = undefined
    if (auth.expiresAt === undefined || connection.link) {
      return
    }
    // Timers take at most about 24.8 days; a later expiry is looked at again then
    const wait = Math.min(auth.expiresAt - Date.now(), 2 ** 31 - 1)
    connection.expiry = setTimeout(() => {
      if (connection.auth !== auth) {
        return
      }
      if (expired(auth)) {
        refuse(connection, 'unauthenticated', 'The token ran out', CloseCode.UNAUTHENTICATED)
      } else {
        expireAt(connection, auth)
      }
    }, wait)
    connection.expiry.unref?.()
  }

  function mayEnter(auth: Authenticated, namespace: string) {
    return auth.namespaces === '*' || auth.namespaces.includes(namespace)
  }

  async function open(connection: Connection, header: Headers[typeof ToServer.OPEN], vector: Uint8Array) {
    const closed = (code: ReasonCode, reason: string) => connection.send(encodeFrame(ToClient.CLOSED, { ref: header.ref, code, reason }))
    const wrong = openIssue(header)
    if (wrong) {
      closed('invalid', wrong)
      return
    }
    const auth = connection.auth!
    if (!mayEnter(auth, header.namespace)) {
      closed('not-allowed', `Not allowed in ${header.namespace}`)
      return
    }
    // Openings under way count too: a burst of OPENs gets no further than one at a time
    const counts = { open: 0, watch: 0 }
    for (const { opening } of connection.openings.values()) {
      counts[opening.mode]++
    }
    for (const mode of connection.opening.values()) {
      counts[mode]++
    }
    // A ref still in use: what it named before is closed first
    const earlier = connection.openings.get(header.ref)
    if (earlier) {
      connection.openings.delete(header.ref)
      earlier.owner.close(earlier.opening)
      counts[earlier.opening.mode]--
    }
    connection.remote.get(header.ref)?.send(encodeFrame(ToServer.CLOSE, { ref: header.ref }))
    connection.remote.delete(header.ref)
    if (counts[header.mode] >= limits[header.mode]) {
      closed('over-limit', `At most ${limits[header.mode]} documents may be ${header.mode === 'open' ? 'open' : 'watched'} on one connection`)
      return
    }
    connection.opening.set(header.ref, header.mode)
    let loaded: DocumentOwner | undefined
    try {
      // Made first when asked and not there, as the caller: a document of the
      // type already there, or made meanwhile, is simply opened
      if (header.create && !owners.has(keyOf(header.namespace, header.id))) {
        const { type, initial } = header.create
        const made = await scoped(auth)
          .create(header.namespace, header.id, type, initial, { ifAbsent: true })
        if (!made.ok) {
          closed(made.code === 'exists' ? 'conflict' : made.code, made.reason)
          return
        }
      }
      loaded = await openHere(connection, header, vector, closed)
    } catch (error) {
      // Answered whatever went wrong, or the client would wait for good; the
      // document goes again when nobody has it open
      report(error, { during: 'open', namespace: header.namespace, id: header.id })
      const held = connection.openings.get(header.ref)
      if (held && !held.owner.openings.has(held.opening)) {
        connection.openings.delete(header.ref)
      }
      closed('unavailable', 'The document could not be opened; try again')
      // Loaded before it went wrong: let go of when nobody has it open
      void owners.get(keyOf(header.namespace, header.id))?.then((owner) => owner && changed(owner), () => undefined)
    } finally {
      connection.opening.delete(header.ref)
      if (loaded) {
        changed(loaded)
      }
    }
  }

  // Opening a document on this node, or forwarding it: the owner it loaded, if any
  async function openHere(
    connection: Connection,
    header: Headers[typeof ToServer.OPEN],
    vector: Uint8Array,
    closed: (code: ReasonCode, reason: string) => void
  ): Promise<DocumentOwner | undefined> {
    if (steppedDown) {
      closed('unavailable', 'This node cannot reach its store now; try again')
      return undefined
    }
    if (node) {
      const where = await place(header.namespace, header.id)
      if (where !== 'here') {
        await forward(connection, header, vector, where)
        return undefined
      }
    }
    let owner: DocumentOwner | undefined
    if (owners.has(keyOf(header.namespace, header.id))) {
      owner = await ownerOf(header.namespace, header.id)
    } else {
      if (loading >= (options.maxLoading ?? 32)) {
        closed('unavailable', 'The server is loading as many documents as it may; try again')
        return undefined
      }
      // A slot taken before waiting, so loads under way are counted
      loading++
      try {
        if (!(await roomForOne())) {
          closed('unavailable', 'The server holds as many documents as it may; try again in a while')
          return undefined
        }
        const quota = quotaOf(options, header.namespace)
        if (openIn(header.namespace, quota.documents) >= quota.documents) {
          closed('over-limit', `This namespace has as many documents open here as it may (${quota.documents})`)
          return undefined
        }
        owner = await ownerOf(header.namespace, header.id)
      } finally {
        loading--
      }
    }
    if (!owner) {
      closed('not-found', `No document ${header.namespace}/${header.id}`)
      return undefined
    }
    const roles = options.authorize
      ? await inTime(options.authorize({ principal: connection.principal, namespace: header.namespace, id: header.id, type: owner.type.name }), 'authorize')
      : ['editor']
    if (!roles) {
      closed('not-found', `No document ${header.namespace}/${header.id}`)
      return owner
    }
    const capabilities = owner.capabilitiesFor({ principal: connection.principal }, roles)
    if (!capabilities.read) {
      closed('not-allowed', 'Not allowed to read this document')
      return owner
    }
    const opening: Opening = {
      peer: connection,
      ref: header.ref,
      mode: header.mode,
      paths: header.paths ?? [],
      roles,
      capabilities,
      awarenessClients: new Set(),
      ...(header.clientId !== undefined ? { clientId: header.clientId } : {}),
      presence: { mode: 'reading', visible: true },
      held: []
    }
    // The client may have left while this was looked up: nothing would close it
    if (!connections.has(connection)) {
      return owner
    }
    connection.openings.set(header.ref, { owner, opening })
    await owner.open(opening, header, vector)
    if (!connections.has(connection)) {
      connection.openings.delete(header.ref)
      owner.close(opening)
    } else if (!owner.openings.has(opening)) {
      connection.openings.delete(header.ref)
    }
    return owner
  }

  function follow(connection: Connection, header: Headers[typeof ToServer.PRESENCE]) {
    if (!header.follow) {
      connection.following.delete(header.namespace)
      unfollowElsewhere(connection, header.namespace)
      return
    }
    if (!mayEnter(connection.auth!, header.namespace)) {
      return
    }
    if (!connection.following.has(header.namespace) && connection.following.size >= MAX_FOLLOWING) {
      refuse(connection, 'over-limit', `A connection follows at most ${MAX_FOLLOWING} namespaces`)
      return
    }
    connection.following.add(header.namespace)
    sendPresence(connection, header.namespace)
    void followElsewhere([connection], header.namespace)
  }

  // ---- Presence across nodes ------------------------------------------------
  //
  // A client's own node asks the nodes holding documents of a namespace it
  // follows, over the client's relays to them: each answers as for any client
  // of its own, filtered by what that client may read, and the answers merge.

  function frameType(frame: Uint8Array): number | undefined {
    try {
      return decoding.readVarUint(decoding.createDecoder(frame))
    } catch {
      return undefined
    }
  }

  function presenceFrom(connection: Connection, address: string, bytes: Uint8Array) {
    const frame = decodeFrame(bytes)
    if (!frame || !isFrame(frame, ToClient.PRESENCE)) {
      return
    }
    const { namespace, entries } = frame.header
    if (!connection.following.has(namespace)) {
      return
    }
    let elsewhere = connection.presenceElsewhere.get(namespace)
    if (!elsewhere) {
      elsewhere = new Map()
      connection.presenceElsewhere.set(namespace, elsewhere)
    }
    elsewhere.set(address, entries)
    sendPresence(connection, namespace)
  }

  // Asks the nodes holding the namespace's documents, those not asked yet, for these followers
  async function followElsewhere(followers: Connection[], namespace: string) {
    const asking = followers.filter((connection) => !connection.fromNode)
    if (!node || !options.storage.holdersIn || !asking.length) {
      return
    }
    let holders: Array<{ holder: string, address: string }>
    try {
      holders = await options.storage.holdersIn(namespace)
    } catch (error) {
      report(error, { during: 'presence', namespace })
      return
    }
    const follow = encodeFrame(ToServer.PRESENCE, { namespace, follow: true })
    for (const connection of asking) {
      for (const where of holders) {
        const asked = connection.presenceElsewhere.get(namespace)
        if (where.holder === node.id || asked?.has(where.address) || !connection.following.has(namespace)) {
          continue
        }
        connection.presenceElsewhere.set(namespace, (asked ?? new Map()).set(where.address, []))
        void relayTo(connection, where).then((relay) => relay.send(follow), () => {
          connection.presenceElsewhere.get(namespace)?.delete(where.address)
        })
      }
    }
  }

  // Stops asking other nodes for a namespace the client no longer follows
  function unfollowElsewhere(connection: Connection, namespace: string) {
    const asked = connection.presenceElsewhere.get(namespace)
    connection.presenceElsewhere.delete(namespace)
    const unfollow = encodeFrame(ToServer.PRESENCE, { namespace, follow: false })
    for (const address of asked?.keys() ?? []) {
      void connection.relays.get(address)?.then((relay) => relay.send(unfollow), () => undefined)
    }
  }

  // Documents move, and nodes take new ones: the nodes holding each followed
  // namespace are looked up again now and then
  const presenceRefresh = node
    ? setInterval(() => {
      const followed = new Map<string, Connection[]>()
      for (const connection of connections) {
        for (const namespace of connection.following) {
          followed.set(namespace, [...(followed.get(namespace) ?? []), connection])
        }
      }
      for (const [namespace, followers] of followed) {
        void followElsewhere(followers, namespace)
      }
    }, PRESENCE_REFRESH)
    : undefined
  presenceRefresh?.unref?.()

  // The roles of whoever a change is for; nothing when `authorize` turns them away
  async function rolesOf(owner: DocumentOwner, actor: Actor): Promise<string[] | null> {
    if (!options.authorize) {
      return ['editor']
    }
    const principal = actor.onBehalfOf ?? actor.principal
    return (await inTime(options.authorize({ principal, namespace: owner.namespace, id: owner.id, type: owner.type.name }), 'authorize')) ?? null
  }

  // The server as one caller: their namespaces, and what `authorize` gives them
  function scoped(auth: Authenticated): ScopedServer {
    const actor = { principal: auth.principal }
    const outside = (namespace: string, id: string): TransactResult =>
      ({ ok: false, code: 'not-found', reason: `No document ${namespace}/${id}` })
    return {
      principal: auth.principal,
      transact: async (namespace, id, change, transactOptions) => mayEnter(auth, namespace)
        ? server.transact(namespace, id, actor, change, transactOptions)
        : outside(namespace, id),
      read: async (namespace, id) => {
        const owner = mayEnter(auth, namespace) ? await localOwner(namespace, id) : undefined
        const roles = owner && await rolesOf(owner, actor)
        if (!owner || !roles || !owner.capabilitiesFor(actor, roles).read) {
          return undefined
        }
        return server.read(namespace, id)
      },
      appendRecord: async (namespace, id, kind, data) => {
        if (!mayEnter(auth, namespace)) {
          throw new Error(`y-quorum: no document ${namespace}/${id}`)
        }
        return server.appendRecord(namespace, id, actor, kind, data)
      },
      create: async (namespace, id, typeName, initial, { ifAbsent, onBehalfOf } = {}) => {
        // Only a service makes documents for someone: a person is named as themselves
        if (onBehalfOf && auth.principal.kind !== 'service') {
          return { ok: false, code: 'not-allowed', reason: 'Only a service creates on behalf of someone' }
        }
        const by: Actor = { principal: auth.principal, ...(onBehalfOf ? { onBehalfOf } : {}) }
        if (!mayEnter(auth, namespace)) {
          return { ok: false, code: 'not-found', reason: `No document ${namespace}/${id}` }
        }
        const roles = options.authorize
          ? (await inTime(options.authorize({
              principal: onBehalfOf ?? auth.principal, namespace, id, type: typeName
            }), 'authorize')) ?? null
          : ['editor']
        if (!roles) {
          return { ok: false, code: 'not-found', reason: `No document ${namespace}/${id}` }
        }
        // As the policy would judge a write that makes all of it, from nothing:
        // one place decides
        const type = types.get(typeName)
        const may = (content: Y.Node) => {
          if (!type?.policy) {
            return roles.some((role) => role === 'editor' || role === 'owner')
          }
          const nothing: ContentView = { get: () => undefined }
          const next = viewOf(content, type.content)
          const paths = fieldPaths(content, type.content)
          const context = { actor: by, roles, layer: 'content', content: nothing, next, paths }
          return type.policy(context).write
        }
        return create(namespace, id, typeName, initial, [], { actor: by, ...(ifAbsent ? { ifAbsent } : {}) }, may)
      }
    }
  }

  // A document made by a client, judged as it: the answer is the result, a
  // refusal included; only a failure of the server's own is an error
  async function createFor(connection: Connection, header: Headers[typeof ToServer.CREATE]) {
    const { call: asked, namespace, id, type, initial, ifAbsent } = header
    if (typeof namespace !== 'string' || typeof id !== 'string' || typeof type !== 'string' ||
      (initial !== undefined && (typeof initial !== 'object' || initial === null || Array.isArray(initial)))) {
      connection.send(encodeFrame(ToClient.RESULT, {
        call: asked, ok: false, code: 'invalid', reason: 'namespace, id and type are strings, initial an object'
      }))
      return
    }
    try {
      const value = await scoped(connection.auth!).create(namespace, id, type, initial, ifAbsent ? { ifAbsent } : {})
      connection.send(encodeFrame(ToClient.RESULT, { call: asked, ok: true, value }))
    } catch (error) {
      report(error, { during: 'create', namespace, id })
      connection.send(encodeFrame(ToClient.RESULT, {
        call: asked, ok: false, code: 'unavailable', reason: 'The document could not be created now'
      }))
    }
  }

  async function call(connection: Connection, header: Headers[typeof ToServer.RPC]) {
    const handler = options.rpc?.[header.name]
    if (!handler) {
      connection.send(encodeFrame(ToClient.RESULT, { call: header.call, ok: false, code: 'not-found', reason: `No function ${header.name}` }))
      return
    }
    try {
      const auth = connection.auth!
      const value = await handler(header.args, { principal: connection.principal, auth, server: scoped(auth) })
      connection.send(encodeFrame(ToClient.RESULT, { call: header.call, ok: true, value }))
    } catch (error) {
      // The host hears of it too: a function that fails is not only the caller's business
      report(error, { during: 'rpc' })
      connection.send(encodeFrame(ToClient.RESULT, { call: header.call, ok: false, code: 'invalid', reason: error instanceof Error ? error.message : String(error) }))
    }
  }

  // ---- Keepalive: a connection that stops answering is closed -----------------

  const keepalive = setInterval(() => {
    for (const connection of connections) {
      if (!connection.alive) {
        connection.socket.terminate()
        continue
      }
      connection.alive = false
      connection.socket.ping()
    }
  }, 30000)
  keepalive.unref()

  // ---- The server ---------------------------------------------------------

  let closing = false

  function attach(httpServer: HttpServer, { path }: { path?: string } = {}) {
    sockets ??= new WebSocketServer({ noServer: true, maxPayload: limits.frame })
    httpServer.on('upgrade', (request, socket, head) => {
      // With a path, upgrades elsewhere are left to the server's other listeners
      if (path !== undefined && new URL(request.url ?? '/', 'http://localhost').pathname !== path) {
        return
      }
      // Shutting down: no one new comes in while documents are stored
      if (closing) {
        socket.destroy()
        return
      }
      sockets!.handleUpgrade(request, socket, head, (ws) => {
        // Closing began while the handshake went on
        if (closing) {
          ws.close(1012, 'The server is shutting down')
          return
        }
        // Past maxConnections: come back later, before any work is done for it
        if (connections.size >= (options.maxConnections ?? 20_000)) {
          ws.close(CloseCode.TRY_AGAIN, 'Too many connections; try again')
          return
        }
        const connection = connect(ws, request)
        ws.on('pong', () => {
          connection.alive = true
        })
      })
    })
  }

  function stats(): ServerStats {
    const namespaces = new Map<string, { documents: number, openings: number }>()
    const count = (namespace: string) => {
      let counted = namespaces.get(namespace)
      if (!counted) {
        counted = { documents: 0, openings: 0 }
        namespaces.set(namespace, counted)
      }
      return counted
    }
    for (const key of owners.keys()) {
      count(key.slice(0, key.indexOf('\u0000'))).documents++
    }
    let fromNodes = 0
    let relays = 0
    for (const connection of connections) {
      fromNodes += connection.fromNode ? 1 : 0
      relays += connection.relays.size
      for (const { owner } of connection.openings.values()) {
        count(owner.namespace).openings++
      }
    }
    return {
      documents: { loaded: owners.size, loading },
      connections: { open: connections.size, fromNodes, relays },
      appends: measured.appendStats(),
      namespaces: busiest(namespaces),
      ...(node
        ? { heartbeat: { age: Math.round(performance.now() - lastBeat), steppedDown } }
        : {})
    }
  }

  // Live while it answers at all; ready while it takes documents: not closing,
  // and with more than one node, in touch with its store. Asks nothing of the store.
  function health() {
    return { live: true, ready: !closing && !steppedDown }
  }

  const server: QuorumServer = {
    health,
    stats,
    attach,
    listen: (port) => new Promise((resolve, reject) => {
      http = createHttpServer((request, response) => {
        const path = new URL(request.url ?? '/', 'http://localhost').pathname
        // For load balancers and orchestrators: nothing in them but the status
        if (path === '/livez') {
          response.writeHead(200).end()
        } else if (path === '/readyz') {
          response.writeHead(health().ready ? 200 : 503).end()
        } else {
          response.writeHead(404).end()
        }
      })
      attach(http)
      // A port in use, say
      http.once('error', reject)
      http.listen(port, () => {
        http!.off('error', reject)
        resolve(http!)
      })
    }),
    create: (namespace, id, type, initial, createOptions) =>
      create(namespace, id, type, initial, [], createOptions),
    transact: async (namespace, id, actor, change, transactOptions) => {
      if (isReserved(actor.principal)) {
        return { ok: false, code: 'not-allowed', reason: `service:${actor.principal.id} is the server's own` }
      }
      const owner = await localOwner(namespace, id)
      const roles = owner && await rolesOf(owner, actor)
      if (!owner || !roles) {
        // Turned away by `authorize` reads as no such document, as for clients
        return { ok: false, code: 'not-found', reason: `No document ${namespace}/${id}` }
      }
      const result = await owner.transact(actor, roles, change, transactOptions)
      changed(owner)
      return result
    },
    read: async (namespace, id) => {
      const owner = await localOwner(namespace, id)
      if (!owner) {
        return undefined
      }
      const read = { json: owner.json(), seq: owner.position, incarnation: owner.incarnation, updatedAt: owner.updatedAt }
      changed(owner)
      return read
    },
    as: (auth) => scoped(auth),
    reauthorize: async (match = {}) => {
      const checks: Array<Promise<void>> = []
      for (const connection of connections) {
        const who = actorKey(connection.principal)
        if (!connection.auth || (match.principal !== undefined && match.principal !== who)) {
          continue
        }
        connection.rolesSeen.clear()
        for (const [ref, { owner, opening }] of connection.openings) {
          if ((match.namespace === undefined || match.namespace === owner.namespace) &&
            (match.id === undefined || match.id === owner.id)) {
            checks.push(recheck(connection, ref, owner, opening))
          }
        }
      }
      await Promise.all(checks)
    },
    disconnect: (key) => {
      for (const connection of connections) {
        if (connection.auth && !connection.fromNode && actorKey(connection.principal) === key) {
          refuse(connection, 'unauthenticated', 'Signed out by the server', CloseCode.UNAUTHENTICATED)
        }
      }
    },
    exportHistory: (namespace, id) => exportLines(namespace, id),
    unreviewed: async (namespace, id) => {
      const owner = await localOwner(namespace, id)
      if (!owner) {
        return undefined
      }
      const found = owner.unreviewed()
      changed(owner)
      return found
    },
    comments: async (namespace, id) => {
      const owner = await localOwner(namespace, id)
      if (!owner) {
        return undefined
      }
      const threads = owner.comments()
      changed(owner)
      return threads
    },
    appendRecord: async (namespace, id, actor: Actor, kind, data) => {
      const owner = await localOwner(namespace, id)
      if (!owner) {
        throw new Error(`y-quorum: no document ${namespace}/${id}`)
      }
      const roles = await rolesOf(owner, actor)
      if (!roles) {
        throw new Error(`y-quorum: no document ${namespace}/${id}`)
      }
      const record = await owner.recordFrom(actor, roles, kind, data)
      changed(owner)
      return record
    },
    send: (namespace, id, message) => {
      void sendMessage(namespace, id, message).catch((error: unknown) =>
        report(error, { during: 'send', namespace, id }))
    },
    people: async (namespace, id) => {
      const owner = await localOwner(namespace, id)
      if (!owner) {
        return {}
      }
      changed(owner)
      return owner.register()
    },
    erasePerson: async (key) => {
      await options.storage.erasePerson(key)
      for (const pending of owners.values()) {
        void pending.then((owner) => owner?.forget(key), () => undefined)
      }
    },
    prune: async (namespace, id, before) => {
      const owner = await localOwner(namespace, id)
      if (!owner) {
        throw new Error(`y-quorum: no document ${namespace}/${id}`)
      }
      await owner.prune(before)
      changed(owner)
    },
    delete: async (namespace, id, actor) => {
      for (const [key, pending] of owners) {
        const owner = await pending
        if (owner && owner.namespace === namespace && (id === undefined || owner.id === id)) {
          owner.closeAll('gone', 'The document was deleted')
          // Nothing more of it is written: not its history, nor to the host
          owner.giveUp()
          forget(key)
          clearTimeout(unloading.get(key))
          unloading.delete(key)
        }
      }
      // An unload under way stores first, so what it stores is deleted too
      const under = [...unloads].filter(([key]) =>
        id === undefined ? key.startsWith(`${namespace}\u0000`) : key === keyOf(namespace, id))
      await Promise.allSettled(under.map(([, done]) => done))
      await options.storage.delete(namespace, id, actor && actorKey(actor.principal))
    },
    close: async () => {
      closing = true
      clearInterval(keepalive)
      for (const link of nodeLinks.values()) {
        void link.then((open) => open.close(), () => undefined)
      }
      for (const connection of connections) {
        connection.socket.close()
      }
      // Each document stored as best it can be, several at a time, and let go as
      // soon as it is, for another node to take at once. The heartbeat goes on
      // meanwhile, so those still being stored are not taken half done.
      const pending = [...owners.values()]
      const next = async (): Promise<void> => {
        const owner = await pending.shift()?.catch(() => undefined)
        if (owner) {
          await owner.unload().catch((error: unknown) =>
            report(error, { during: 'unload', namespace: owner.namespace, id: owner.id }))
          letGo(owner)
        }
        if (pending.length) {
          await next()
        }
      }
      await Promise.all(Array.from({ length: Math.min(UNLOADING_AT_ONCE, pending.length) }, next))
      clearInterval(beats)
      clearInterval(presenceRefresh)
      owners.clear()
      loaded.clear()
      await Promise.allSettled([...unloads.values()])
      await new Promise<void>((resolve) => (sockets ? sockets.close(() => resolve()) : resolve()))
      await new Promise<void>((resolve) => (http ? http.close(() => resolve()) : resolve()))
      await options.storage.close?.()
    }
  }
  return server
}

export type { Principal }

/** Everyone a set of comment threads names */
function authorsOf(threads: CommentThread[]): CommentAuthor[] {
  return threads.flatMap((thread) => [
    thread.author,
    ...(thread.onBehalfOf ? [thread.onBehalfOf] : []),
    ...(thread.resolved ? [thread.resolved.by] : []),
    ...thread.comments.flatMap((comment) =>
      [comment.author, ...(comment.onBehalfOf ? [comment.onBehalfOf] : [])])
  ])
}

// Every field a document holds, as paths: plain values, text fields, sets, and
// list items by key, down to what they hold
function fieldPaths(node: Y.Node, schema: ObjectField, at: Path = []): Path[] {
  const paths: Path[] = []
  for (const [key, field] of Object.entries(schema.fields)) {
    const value = node.getAttr(key)
    const path = [...at, key]
    if (field.kind === 'object' && value instanceof Y.Node) {
      paths.push(...fieldPaths(value, field, path))
    } else if (field.kind === 'list' && value instanceof Y.Node) {
      for (const item of itemsOf(value, field)) {
        paths.push(...fieldPaths(item, field.of, [...path, `#${String(item.getAttr(field.key))}`]))
      }
    } else if (value !== undefined) {
      paths.push(path)
    }
  }
  return paths
}

// An ArrayBuffer, also one from another realm, which `instanceof` does not know
function isArrayBuffer(data: unknown): boolean {
  return data instanceof ArrayBuffer ||
    Object.prototype.toString.call(data) === '[object ArrayBuffer]'
}
