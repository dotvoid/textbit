// The handles an app holds: a document, or a watch of some of its fields. They
// share the client's state of the document, and the client tells them what happens
import * as Y from '@y/y'
import type { ActorClaim, Layer } from './protocol'
import { CommentsOfHandle, type Comments } from './commentsHandle'
import {
  LiveAttributionsRenderer, contentOf, type ChangesOf, type Unreviewed
} from './attributions'
import {
  QuorumError, type DocumentEvents, type WatchEvents, type DocumentHandle, type WatchHandle,
  type RecordOptions
} from './clientTypes'
import type { QuorumClient } from './client'
import {
  Emitter, waiting, REVERT, type Fn, type DocState, type ViewMode, type WatchState
} from './docState'

/** What every handle has: listeners, to which the client delivers events */
export class Listeners<E extends object> {
  readonly events = new Emitter<E>()

  on<K extends keyof E>(event: K, fn: Fn<E[K]>): () => void {
    return this.events.on(event, fn)
  }

  off<K extends keyof E>(event: K, fn: Fn<E[K]>): void {
    this.events.off(event, fn)
  }
}

export class Handle extends Listeners<DocumentEvents> implements DocumentHandle {
  private released = false
  /** What this view said it does; the document's mode is its views' together */
  viewMode: ViewMode | undefined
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
      this.viewMode = { mode, visible }
      this.client.setMode(this.state)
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
    if (this.viewMode) {
      this.viewMode = undefined
      this.client.setMode(this.state)
    }
    this.client.release(this.state)
  }
}

export class Watch extends Listeners<WatchEvents> implements WatchHandle {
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

export class HandleDiffRenderer extends Y.DiffRenderer {
  onDestroy: (() => void) | undefined

  override destroy(): void {
    super.destroy()
    const done = this.onDestroy
    this.onDestroy = undefined
    done?.()
  }
}

/** Whether the content has everything a transaction brought: inserts and deletes alike */
