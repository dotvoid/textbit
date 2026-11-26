// A document's history as it is written: writes of one actor folded into one
// entry for a while, each entry sealed into the chain after the one before
import * as Y from '@y/y'
import type { Layer } from '@dotvoid/y-quorum-client/protocol'
import { actorKey } from '@dotvoid/y-quorum-client/model'
import type { Actor, LogEntry } from './types'
import { seal, type ActorKeys, type HistoryEntry, type HistoryKind } from './history'

const CONTENT = 'content'

/** How long writes of one actor are folded into one history entry at most */
const BATCH_MS = 10_000

/** Writes being folded into the next history entry */
interface Batch {
  key: string
  layer: Layer
  actor: ActorKeys
  connection?: string
  kind: HistoryKind
  refs?: Record<string, string>
  from: number
  to: number
  at: number
  until: number
  updates: Uint8Array[]
  timer: ReturnType<typeof setTimeout>
  /**
   * A write in the fork by the same person, just after: held back until the
   * next write tells whether it was their writing passed on to the content
   */
  aside?: LogEntry
}

/** What the chain needs of the document it belongs to */
export interface ChainHost {
  /** The document, as the chain names it: `namespace/id` */
  doc: string
  /** Runs a task in turn with the document's other work */
  serial<T>(task: () => Promise<T> | T): Promise<T>
  failed(error: unknown, during: string): void
  /** Whether the document has passed to another node */
  lost(): boolean
  /** Stores an entry, fenced as the document's writes are */
  append(entry: HistoryEntry): Promise<void>
  /** Names an actor in the register before the chain names them by key */
  enrol(actor: Actor): Promise<void>
}

export class HistoryChain {
  private batch: Batch | undefined

  constructor(
    private readonly host: ChainHost,
    /** The last entry sealed, and the last log position it folds */
    public head: { seq: number, hash: string, to: number }
  ) {}

  /** Stops the timer of the open entry: the document is let go */
  stop(): void {
    clearTimeout(this.batch?.timer)
  }

  async fold(entry: LogEntry, connection: string | undefined, kind: HistoryKind, refs?: Record<string, string>, echoed = false) {
    const { actor } = entry
    const keyOf = (layer: Layer) =>
      JSON.stringify([layer, actor.by, actor.onBehalfOf ?? null, actor.run ?? null, connection ?? null, kind])
    const key = keyOf(entry.layer)
    const open = this.batch
    const aside = open?.aside
    const writing = echoed && entry.layer === CONTENT && kind === 'edit'
    if (open && aside) {
      if (writing && aside.seq === entry.seq - 1 && open.key === key && entry.at - open.at <= BATCH_MS) {
        open.aside = undefined
        this.extend(open, aside)
        this.extend(open, entry)
        return
      }
      await this.flush()
    } else if (open && writing && open.layer === 'suggestions' && open.to === entry.seq - 1 && open.key === keyOf('suggestions')) {
      // The first of them: the write in the fork leaves its entry for this one
      const update = open.updates.pop()!
      const at = open.until
      open.to -= 1
      if (open.updates.length) {
        await this.flush()
      } else {
        clearTimeout(open.timer)
        this.batch = undefined
      }
      this.start({ ...entry, seq: entry.seq - 1, at, update }, key, connection, kind, refs)
      this.extend(this.batch!, entry)
      return
    } else if (open && entry.layer === 'suggestions' && kind === 'edit' && open.layer === CONTENT && open.key === keyOf(CONTENT) && open.to === entry.seq - 1) {
      open.aside = entry
      return
    }
    if (this.batch && (this.batch.key !== key || kind !== 'edit' || entry.at - this.batch.at > BATCH_MS)) {
      await this.flush()
    }
    if (this.batch) {
      this.extend(this.batch, entry)
    } else {
      this.start(entry, key, connection, kind, refs)
    }
    if (kind !== 'edit') {
      await this.flush()
    }
  }

  private extend(batch: Batch, entry: LogEntry) {
    batch.to = entry.seq
    batch.until = entry.at
    batch.updates.push(entry.update)
  }

  private start(entry: LogEntry, key: string, connection: string | undefined, kind: HistoryKind, refs?: Record<string, string>) {
    this.batch = {
      key, layer: entry.layer, actor: entry.actor, kind, from: entry.seq, to: entry.seq, at: entry.at, until: entry.at,
      updates: [entry.update],
      ...(connection ? { connection } : {}),
      ...(refs ? { refs } : {}),
      // Written once the time is up, even when nothing follows
      timer: this.flushLater()
    }
  }

  private flushLater() {
    return setTimeout(() => void this.host.serial(() => this.flush())
      .catch((error: unknown) => this.host.failed(error, 'history')), BATCH_MS)
  }

  /** Seals the open history entry into the chain and stores it */
  async flush(): Promise<void> {
    const batch = this.batch
    if (!batch) {
      return
    }
    this.batch = undefined
    clearTimeout(batch.timer)
    try {
      await this.seal(batch)
    } catch (error) {
      // Not stored: kept, to be sealed again, so the chain leaves out nothing
      if (!this.host.lost() && !this.batch) {
        this.batch = batch
        batch.timer = this.flushLater()
      }
      throw error
    }
    // A write in the fork that nothing followed: an entry of its own
    if (batch.aside) {
      const aside = batch.aside
      const keyed = JSON.parse(batch.key) as unknown[]
      this.start(aside, JSON.stringify(['suggestions', ...keyed.slice(1)]), batch.connection, 'edit')
      await this.flush()
    }
  }

  private async seal(batch: Batch) {
    const entry = seal({
      doc: this.host.doc,
      seq: this.head.seq + 1,
      from: batch.from, to: batch.to, layer: batch.layer, at: batch.at, until: batch.until,
      actor: batch.actor, kind: batch.kind,
      ...(batch.connection ? { connection: batch.connection } : {}),
      ...(batch.refs ? { refs: batch.refs } : {}),
      payload: Y.mergeUpdates(batch.updates)
    }, this.head.hash)
    // The head moves once the entry is stored: a failed write leaves the
    // chain as it was, and the log's writes are folded again on the next load
    await this.host.append(entry)
    this.head = { seq: entry.seq, hash: entry.hash, to: entry.to }
  }

  /**
   * An entry of the history beside the writes, taking no log position: a
   * review, a record. Sealed after what is being folded, at the position
   * reached.
   */
  async sealAside(kind: HistoryKind, actor: Actor, connection: string | undefined, refs: Record<string, string>, payload: Uint8Array) {
    await this.flush()
    await this.host.enrol(actor)
    const at = Date.now()
    const entry = seal({
      doc: this.host.doc, seq: this.head.seq + 1,
      from: this.head.to, to: this.head.to, layer: 'content', at, until: at,
      actor: keysOf(actor), ...(connection ? { connection } : {}), kind, refs, payload
    }, this.head.hash)
    await this.host.append(entry)
    this.head = { seq: entry.seq, hash: entry.hash, to: entry.to }
  }

}

/** Who acted, by key: the names are in the register */
export function keysOf(actor: Actor): ActorKeys {
  return {
    by: actorKey(actor.principal),
    ...(actor.onBehalfOf ? { onBehalfOf: actorKey(actor.onBehalfOf) } : {}),
    ...(actor.run ? { run: actor.run } : {}),
    ...(actor.model ? { model: actor.model } : {})
  }
}
