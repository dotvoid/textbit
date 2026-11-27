// The y-quorum wire protocol, shared by the client and the server. Internal:
// its frames change without a major version. Apps take the types they need,
// such as `Principal` and `Capabilities`, from the client's main entry.
//
// One WebSocket carries any number of documents. Every frame is binary:
//
//   varuint   frame type
//   varstring header, as JSON
//   varbytes  payload: a Y.js update, a state vector or an awareness update;
//             empty when the frame has none
//
// Documents are addressed by `ref`, a number the client chooses when it opens
// one, so frames stay short. A client can open the same document only once at a
// time: every view of it in the page shares that one opening.
//
// A document is a Y.Doc per layer: `content`, and beside it `comments` and
// `suggestions` for a type that has them. Suggestions are a fork of the
// content, as in Y.js 14: the content flows into it, and what is suggested
// stays there until it is accepted into the content. Only the content travels in payloads of OPEN and OPENED;
// the other layers' state vectors and missing updates go in the header, base64.
import * as encoding from 'lib0/encoding'
import * as decoding from 'lib0/decoding'

/** The version of this protocol. A client speaking another is told to reload. */
export const PROTOCOL_VERSION = 1

/** A document's layers, each a Y.Doc of its own */
export type Layer = 'content' | 'comments' | 'suggestions'

/** Frames a client sends */
export const ToServer = {
  /** First frame: who this is */
  HELLO: 1,
  /** Open a document, or watch some of its fields; payload: the client's state vector */
  OPEN: 2,
  /** Close a document the client opened */
  CLOSE: 3,
  /** A change to a document; payload: the Y.js update */
  UPDATE: 4,
  /** Presence in a document; payload: an awareness update */
  AWARENESS: 5,
  /** Append a record to a document */
  RECORD: 6,
  /** Call a host's function */
  RPC: 7,
  /** A fresh token, without reconnecting */
  TOKEN: 8,
  /** Keep the connection alive; also answers the server's ping */
  PING: 9,
  /** What the person is doing in an open document: reading or editing */
  MODE: 10,
  /** Follow who has which documents open in a namespace */
  PRESENCE: 11,
  /** Save: the client's state vector; the server answers once it holds all of it. With history, a version. */
  SAVE: 12,
  /** A version's content, for showing it or comparing; answered with RESULT, the state as payload */
  VERSION: 13,
  /** Restore a version, as a new change; answered with RESULT */
  RESTORE: 14,
  /** A person reviewed what agents wrote: one run's, or all of it; answered with RESULT */
  REVIEW: 15,
  /** What agents wrote that nobody has reviewed; answered with RESULT */
  UNREVIEWED: 16,
  /** From another node only: a host's message for those with a document open there */
  NODE_MESSAGE: 17,
  /** Create a document, judged as the caller; answered with RESULT, a `CreateResult` */
  CREATE: 18
} as const

/** Frames a server sends */
export const ToClient = {
  /** The answer to HELLO: who the server takes the client to be, and the limits */
  WELCOME: 101,
  /** The connection is refused or closed, with a reason */
  REFUSED: 102,
  /** A document is open; payload: what the client is missing */
  OPENED: 103,
  /** A document was closed by the server */
  CLOSED: 104,
  /** Someone else's change; payload: the Y.js update */
  UPDATE: 105,
  /** A change of the client's is stored */
  ACK: 106,
  /** A change of the client's is refused; payload: the refused update */
  REJECTED: 107,
  /** Others' presence; payload: an awareness update */
  AWARENESS: 108,
  /** The watched fields, as JSON */
  PROJECTION: 109,
  /** Records appended to a document */
  RECORDS: 110,
  /** What the client may now do in a document, from a position in its log on */
  POLICY: 111,
  /** Who has which documents open in a namespace */
  PRESENCE: 112,
  /** A message from the host to a document's clients */
  MESSAGE: 113,
  /** The result of an RPC */
  RESULT: 114,
  /** The answer to PING */
  PONG: 115,
  /** A save is done: the version holding everything the client had */
  SAVED: 116,
  /** Who wrote what in a change just stored; payload: a Y.js ContentMap */
  ATTRIBUTIONS: 117,
  /** Versions just made */
  VERSIONS: 118,
  /** Names for keys a document's records, versions, comments and attributions use */
  PEOPLE: 119
} as const

/** Why something was refused, in a fixed place: `header.code` */
export type ReasonCode =
  | 'unauthenticated'
  | 'not-allowed'
  | 'not-found'
  | 'gone'
  | 'over-limit'
  | 'stale-protocol'
  | 'invalid'
  | 'conflict'
  | 'client-id-taken'
  | 'unavailable'
  | 'principal-changed'

/** What a person or program is, as the server decided at authentication */
export interface Principal {
  /** A person, an agent acting for one, or a service of the host's */
  kind: 'person' | 'agent' | 'service'
  /** Unique among principals of its kind */
  id: string
  /** The name shown to others */
  name: string
  /** e.g. a colour, for presence */
  [extra: string]: unknown
}

/** Someone in a document's attributions */
export interface Person {
  /** A person, an agent or a service */
  kind: 'person' | 'agent' | 'service'
  /** Their id, the part of the key after the colon */
  id: string
  /** The name to show for them */
  name: string
}

/**
 * What creating a document did: made, at log position 0, or found with
 * `ifAbsent`; or why not. `exists` also for an id that was deleted, as ids are
 * never used again; `invalid` for an unknown type, a namespace or id that is
 * not allowed, or JSON that does not fit the type or its rules; `not-allowed`
 * where the policy does not let the caller write such a document, or for an
 * actor the server keeps for itself; `not-found` outside the caller's
 * namespaces, or where `authorize` gives them nothing.
 */
export type CreateResult =
  | {
    /** Made, or found with `ifAbsent` */
    ok: true
    /** The log position it is at: 0 when just made */
    seq: number
    /** Which life of the id this is: changes when a document is replaced */
    incarnation: string
    /** It was there already, and `ifAbsent` was given */
    existed?: true
  }
  | {
    /** Not made */
    ok: false
    /** Why not, as above */
    code: 'exists' | 'invalid' | 'not-allowed' | 'not-found'
    /** Why not, in words, for logs rather than people */
    reason: string
  }

/** A version of a document's content: its state at a position in the log */
export interface VersionInfo {
  /** Its id, to ask for it with `version`, `compare` or `restore` */
  id: string
  /** The log position it is at */
  seq: number
  /** When it was made */
  at: number
  /** Who made it, by key, e.g. `person:alice`: the name is in the document's people */
  by: string
  /** The label it was saved with, if any */
  label?: string
  /** Made with the document, saved by someone, or made by the server before a restore */
  kind: 'created' | 'saved' | 'before-restore'
}

/** What an agent working through a person's connection says about itself */
export interface ActorClaim {
  /** The agent's id, unique within the person's agents */
  agent: string
  /** The name to show for it */
  name?: string
  /** One piece of work, so its changes can be reviewed or taken back together */
  run?: string
  /** The model it runs on, kept in the history */
  model?: string
}

/**
 * What someone may do with comments: nothing; open threads, reply, and edit,
 * delete and resolve their own; or also resolve and delete anyone's. Nobody
 * edits someone else's words.
 */
export type CommentRights = 'none' | 'own' | 'all'

/** What may be done in a document, as the server's policy decided */
export interface Capabilities {
  /** May read the document */
  read: boolean
  /** May change the content */
  write: boolean
  /** Record kinds this connection may append */
  records?: string[]
  /** What this connection may do with comments; `'none'` where the type has none */
  comments?: CommentRights
  /** For a type with history: see versions, also make them, or also restore them */
  versions?: 'read' | 'create' | 'restore'
  /**
   * For a type with suggestions: none, only see them; `own`, suggest and
   * edit and withdraw one's own; `all`, also accept and reject anyone's
   */
  suggestions?: 'none' | 'own' | 'all'
}

/**
 * Someone as others see them in presence and awareness: their kind and id,
 * and the fields the server's `presence` option gives, by default their name
 */
export interface Presence {
  /** A person, an agent or a service */
  kind: 'person' | 'agent' | 'service'
  /** Their id */
  id: string
  /** Their name, unless the server's `presence` option leaves it out */
  name?: string
  /** What else the server's `presence` option gives, e.g. a colour */
  [field: string]: unknown
}

/**
 * Presence in a namespace: who has which document open, doing what. Watching a
 * document is not presence: a list of documents is not having them open.
 */
export interface PresenceEntry {
  /** Who has it open */
  principal: Presence
  /** The document's namespace */
  namespace: string
  /** The document's id */
  id: string
  /** What they are doing in it, as their client said with `setMode` */
  mode: 'reading' | 'editing'
  /** Whether the page showing it is visible */
  visible: boolean
}

/** A record of a document: something that happened, never edited */
export interface DocumentRecord {
  /** Its number among the document's records, from 1 */
  seq: number
  /**
   * The log position it belongs to: the entry it was stored with, or for a
   * record on its own, the position the log was at
   */
  logSeq: number
  /** What sort of record it is, one the type declares */
  kind: string
  /** When it was stored, in milliseconds since the epoch */
  at: number
  /** Who made it, by key, e.g. `person:alice`: the name is in the document's people */
  actor: string
  /** For an agent's record: the person it acted for, by key */
  onBehalfOf?: string
  /** What the record says, as JSON */
  data: unknown
  /**
   * The id the client sent it with, kept so a record sent again after a lost
   * acknowledgement is stored once, across restarts and nodes too
   */
  id?: string
}

/** What one connection may do, as the server set it */
export interface Limits {
  /** Documents one connection may have open */
  open: number
  /** Documents one connection may watch */
  watch: number
  /** Largest frame, in bytes */
  frame: number
}

/** The server's answer to HELLO, and what `client.ready` resolves with */
export interface Welcome {
  /** The protocol version the server speaks */
  protocol: number
  /** Who the server takes the client to be */
  principal: Principal
  /** The namespaces the client may open documents in, or `'*'` for all */
  namespaces: string[] | '*'
  /** What one connection may do */
  limits: Limits
}

/** The headers of each frame */
export interface Headers {
  [ToServer.HELLO]: { protocol: number, token: string }
  [ToServer.OPEN]: {
    ref: number
    namespace: string
    id: string
    mode: 'open' | 'watch'
    /** For watching: the fields, as dot paths or as segments */
    paths?: Array<string | string[]>
    /** The Y.js client id this client will write the document with */
    clientId?: number
    /** The incarnation of a copy the client kept, if any */
    incarnation?: string
    /** The client's state vector of each layer besides the content, base64 */
    layers?: Partial<Record<Layer, string>>
    /** Made first, as the caller, when there is no such document: one round trip for both */
    create?: { type: string, initial?: Record<string, unknown> }
  }
  [ToServer.CLOSE]: { ref: number }
  [ToServer.UPDATE]: { ref: number, layer: Layer, seq: number, claim?: ActorClaim }
  [ToServer.AWARENESS]: { ref: number }
  /** `id`: the same for a record sent again, so it is stored once */
  [ToServer.RECORD]: {
    ref: number, seq: number, kind: string, data: unknown, claim?: ActorClaim, id?: string
    /** Only while the document is at this log position: otherwise refused with `conflict` */
    ifSeq?: number
  }
  [ToServer.RPC]: { call: number, name: string, args: unknown }
  [ToServer.CREATE]: {
    call: number, namespace: string, id: string, type: string, initial?: Record<string, unknown>, ifAbsent?: boolean
  }
  [ToServer.TOKEN]: { token: string }
  [ToServer.PING]: Record<string, never>
  [ToServer.MODE]: { ref: number, mode: 'reading' | 'editing', visible: boolean }
  [ToServer.PRESENCE]: { namespace: string, follow: boolean }
  [ToServer.SAVE]: { ref: number, call: number, label?: string }
  /** A version by its id, or the content at a log position */
  [ToServer.VERSION]: { ref: number, call: number, id?: string, seq?: number }
  [ToServer.RESTORE]: { ref: number, call: number, id: string }
  [ToServer.REVIEW]: { ref: number, call: number, run?: string }
  [ToServer.UNREVIEWED]: { ref: number, call: number }
  [ToServer.NODE_MESSAGE]: { namespace: string, id: string, message: unknown }

  [ToClient.WELCOME]: Welcome
  [ToClient.REFUSED]: { code: ReasonCode, reason: string }
  [ToClient.OPENED]: {
    ref: number
    type: string
    incarnation: string
    capabilities: Capabilities
    /** The document's log position the capabilities hold from */
    seq: number
    /** The server's state vector, base64: the client sends what is beyond it */
    stateVector?: string
    /** For watching: the projection */
    projection?: unknown
    /** The records so far */
    records?: DocumentRecord[]
    /** The layers besides the content the type has: the server's state vector and what the client lacks, base64 */
    layers?: Partial<Record<Layer, { stateVector: string, missing: string }>>
    /** For a type with history: who wrote what in each layer, Y.js ContentMaps, base64 */
    attributions?: Partial<Record<Layer, string>>
    /** Names for the keys the document uses, e.g. `person:alice` */
    people?: Record<string, Person>
    /** For a type with history: its versions, oldest first */
    versions?: VersionInfo[]
  }
  [ToClient.CLOSED]: { ref: number, code: ReasonCode, reason: string }
  [ToClient.UPDATE]: { ref: number, layer: Layer, /** The log position it was stored at */ log?: number }
  [ToClient.ACK]: {
    ref: number
    seq: number
    log: number
    /**
     * Stored, then undone where the policy does not allow it; `suggested` when
     * what was undone is the writer's suggestion now
     */
    reverted?: { code: ReasonCode, reason: string, paths: string[][], suggested?: boolean }
  }
  [ToClient.REJECTED]: { ref: number, seq: number, code: ReasonCode, reason: string }
  [ToClient.AWARENESS]: { ref: number }
  [ToClient.PROJECTION]: { ref: number, projection: unknown }
  [ToClient.RECORDS]: { ref: number, records: DocumentRecord[], seq?: number }
  [ToClient.POLICY]: { ref: number, seq: number, capabilities: Capabilities }
  [ToClient.PRESENCE]: { namespace: string, entries: PresenceEntry[] }
  [ToClient.MESSAGE]: { ref: number, message: unknown }
  [ToClient.RESULT]: { call: number, ok: boolean, value?: unknown, code?: ReasonCode, reason?: string }
  [ToClient.PONG]: Record<string, never>
  [ToClient.SAVED]: { ref: number, call: number, log: number }
  [ToClient.ATTRIBUTIONS]: { ref: number, layer: Layer }
  [ToClient.VERSIONS]: { ref: number, versions: VersionInfo[] }
  [ToClient.PEOPLE]: { ref: number, people: Record<string, Person> }
}

export type FrameType = keyof Headers

export interface Frame<T extends FrameType = FrameType> {
  type: T
  header: Headers[T]
  payload: Uint8Array
}

const EMPTY = new Uint8Array(0)

export function encodeFrame<T extends FrameType>(type: T, header: Headers[T], payload: Uint8Array = EMPTY): Uint8Array {
  const encoder = encoding.createEncoder()
  encoding.writeVarUint(encoder, type)
  encoding.writeVarString(encoder, JSON.stringify(header))
  encoding.writeVarUint8Array(encoder, payload)
  return encoding.toUint8Array(encoder)
}

/** A frame, or nothing when the bytes are not one */
export function decodeFrame(data: Uint8Array): Frame | undefined {
  try {
    const decoder = decoding.createDecoder(data)
    const type = decoding.readVarUint(decoder) as FrameType
    const header = JSON.parse(decoding.readVarString(decoder)) as Headers[FrameType]
    const payload = decoding.readVarUint8Array(decoder)
    return { type, header, payload }
  } catch {
    return undefined
  }
}

/** Narrows a frame to its type */
export function isFrame<T extends FrameType>(frame: Frame, type: T): frame is Frame<T> {
  return frame.type === type
}

/**
 * WebSocket close codes. 4400-4499 tell a client not to reconnect, but for a
 * refused token once it has been welcomed: it asks for a new token and tries again
 */
export const CloseCode = {
  /** The token could not be checked now, e.g. the identity provider did not answer: try again */
  TRY_AGAIN: 1013,
  /** The token was refused */
  UNAUTHENTICATED: 4401,
  /** The client's protocol is too old: reload */
  STALE_PROTOCOL: 4426,
  /** The principal changed on this connection */
  PRINCIPAL_CHANGED: 4409
} as const
