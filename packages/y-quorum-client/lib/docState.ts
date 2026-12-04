// The state the client keeps of each document and watch, and the small helpers
// that work on it
import * as Y from '@y/y'
import { Awareness } from '@y/protocols/awareness'
import type {
  ActorClaim, Capabilities, DocumentRecord, Layer, Person, ReasonCode, VersionInfo
} from './protocol'
import type { LiveAttributionsRenderer } from './attributions'
import type { Saving } from './clientTypes'
import type { Handle, Listeners, Watch } from './handles'

export type Fn<A> = (arg: A) => void

export class Emitter<E extends object> {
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

export interface LocalUpdate {
  layer: Layer
  update: Uint8Array
  claim?: ActorClaim
  /** Set once sent in the current opening */
  seq?: number
}

// Whether a document has changes or records the server has not stored yet
export function waiting(state: { local: unknown[], pendingRecords: unknown[] }): boolean {
  return state.local.length > 0 || state.pendingRecords.length > 0
}

// Local updates in order, those next to each other of one layer and claim together
export function runsOf(local: LocalUpdate[]) {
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

export interface PendingRecord {
  kind: string
  data: unknown
  claim?: ActorClaim
  ifSeq?: number
  seq?: number
  /** The same each time it is sent, so the server stores it once */
  id?: string
}

export interface Waiter<T> {
  resolve: (value: T) => void
  reject: (error: Error) => void
}

export type Phase = 'idle' | 'opening' | 'open' | 'closed'

export interface Opening {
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

export interface DocState extends Opening {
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
  /** Made first, as the caller, when the server has no such document */
  create?: { type: string, initial?: Record<string, unknown> }
  /** Reading what is kept on the device, before the first OPEN */
  restoring?: Promise<void>
  /** The kept rows of unsent work this client wrote or took over, in order; a record's by its id */
  unsentKeys: Array<{ key: number, record?: string, layer?: Layer }>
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
  /** When the person's own changes are kept at the latest */
  keepDue?: number
  /** Changed since the copy was last kept */
  unkept?: boolean
  /** Let go of: nothing more of it is kept */
  forgotten?: boolean
  /** The server refused what the copy holds: the next one kept replaces it */
  replaceCopy?: boolean
  /** Who waits for everything to be stored */
  flushes: Array<Waiter<number | undefined>>
  /** The mode last sent, of all views together */
  mode?: ViewMode
  /** Whether the OPEN on its way asked to create the document */
  createSent?: boolean
  claims: WeakMap<object, ActorClaim>
  handles: Set<Handle>
  waiters: Waiter<void>[]
}

export interface ViewMode {
  mode: 'reading' | 'editing'
  visible: boolean
}

export interface Aside {
  doc?: Y.Doc
  commentsDoc?: Y.Doc
  suggestionsDoc?: Y.Doc
  /** Stops collecting what is written into the old Y.Docs */
  stop: () => void
}

export interface LayerDocs {
  doc: Y.Doc
  commentsDoc: Y.Doc
  suggestionsDoc: Y.Doc
}

// The Y.Docs a document is sent from and opened with: those being rebuilt aside, when they are
export function docsOf(state: DocState): LayerDocs {
  return {
    doc: state.aside?.doc ?? state.doc,
    commentsDoc: state.aside?.commentsDoc ?? state.commentsDoc,
    suggestionsDoc: state.aside?.suggestionsDoc ?? state.suggestionsDoc
  }
}

export interface WatchState extends Opening {
  kind: 'watch'
  paths: Array<string | string[]>
  value: Record<string, unknown>
  handles: Set<Watch>
  waiters: Waiter<void>[]
}

export function emitAll<E extends object, K extends keyof E>(
  handles: Set<Listeners<E>>,
  event: K,
  arg: E[K]
): void {
  for (const handle of [...handles]) {
    handle.events.emit(event, arg)
  }
}

export function keyOf(namespace: string, id: string): string {
  return `${namespace}\u0000${id}`
}

/** The origin of suggested reverts: neither the server's nor anyone typing */
export const REVERT = {}

/** A diff renderer a handle keeps current, until it is destroyed */
export function inContent(content: Y.Doc, tr: Y.Transaction): boolean {
  const inserted = Y.diffIdSet(tr.insertSet, Y.createInsertSetFromStructStore(content.store, false))
  return inserted.isEmpty() &&
    Y.diffIdSet(tr.deleteSet, Y.createDeleteSetFromStructStore(content.store)).isEmpty()
}

/** The Y.Doc of a document's layer */
/** How long after the server's changes the copy on the device is kept */
export const KEEP_AFTER = 2000
/** How long after the person's own change: a burst of typing is one write */
export const KEEP_OWN_AFTER = 300
/** At the latest, after the first of the person's changes the copy does not have */
export const KEEP_OWN_MOST = 2000

export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

export function layerDoc(state: DocState, layer: Layer): Y.Doc {
  return layer === 'comments' ? state.commentsDoc : layer === 'suggestions' ? state.suggestionsDoc : state.doc
}

/** A fork of the content: it keeps what it deletes, to show it struck */
export function newFork(): Y.Doc {
  return new Y.Doc({ gc: false, isSuggestionDoc: true })
}

/** An empty Y.Doc to start a layer again in, under a client id of its own */
// An awareness showing nobody until something shows itself, an editor's
// cursor say: a document open only to be listed sends no presence
export function noPresence(awareness: Awareness): Awareness {
  awareness.setLocalState(null)
  // Its check for outdated states runs every few seconds for as long as it
  // lives: under Node it alone would keep a finished worker running
  unref((awareness as unknown as { _checkInterval?: ReturnType<typeof setInterval> })._checkInterval)
  return awareness
}

// Under Node, a timer that does not keep the process running; in a browser, nothing
export function unref(timer: ReturnType<typeof setTimeout> | undefined): void {
  (timer as { unref?: () => void } | undefined)?.unref?.()
}

// Local updates by layer, in order
export function byLayer(local: LocalUpdate[]): Partial<Record<Layer, Uint8Array[]>> {
  const out: Partial<Record<Layer, Uint8Array[]>> = {}
  for (const { layer, update } of local) {
    (out[layer] ??= []).push(update)
  }
  return out
}

// A copy of a Y.Doc as it is now, which nothing changes
export function frozenCopy(doc: Y.Doc): Y.Doc {
  const copy = new Y.Doc({ gc: false })
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc))
  return copy
}

export function freshDoc(old: Y.Doc): Y.Doc {
  const doc = new Y.Doc()
  while (doc.clientID === old.clientID) {
    doc.clientID = newClientId()
  }
  return doc
}

export function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary)
}

export function newClientId(): number {
  return Math.floor(Math.random() * Number.MAX_SAFE_INTEGER)
}

export function hasContent(update: Uint8Array): boolean {
  const { structs, ds } = Y.decodeUpdate(update)
  return structs.length > 0 || !ds.isEmpty()
}

export function fromBase64(text: string): Uint8Array {
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

export function toRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

export function reasonOfClose(code: number): ReasonCode {
  if (code === 4401) {
    return 'unauthenticated'
  }
  if (code === 4426) {
    return 'stale-protocol'
  }
  return 'not-allowed'
}

/**
 * The kept rows that go with work handed back: a record's own, or a layer's
 * updates, never another layer's or a record waiting on its own
 */
export function rowsOf(
  rows: DocState['unsentKeys'], of: { record: string } | { layer: Layer | undefined }
): DocState['unsentKeys'] {
  return rows.filter((row) => ('record' in of
    ? row.record === of.record
    : row.record === undefined && row.layer === of.layer))
}
