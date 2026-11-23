// A document's comments, for one handle: read them, follow them, and write
// them in the name of whoever is logged in, or of an agent working for them.
// The server checks every write; this only makes the right ones easy.
import * as Y from '@y/y'
import {
  COMMENTS,
  addReply,
  addThread,
  deleteComment,
  editComment,
  readThreads,
  setResolved,
  type CommentAnchor,
  type CommentThread
} from './comments'
import type { TBComments } from '@dotvoid/textbit/headless'
import { actorKey } from './attributions'
import type { ActorClaim, CommentRights, Layer, Person, Principal } from './protocol'

/** What a handle needs to give for its comments */
export interface CommentsHost {
  readonly commentsDoc: Y.Doc
  readonly capabilities: { comments?: CommentRights }
  /** Names for the keys comments keep their authors by */
  readonly people: Readonly<Record<string, Person>>
  claimOrigin(claim: ActorClaim): object
  on(event: 'rebuilt', fn: (arg: { doc: Y.Doc, layer: Layer }) => void): void
  off(event: 'rebuilt', fn: (arg: { doc: Y.Doc, layer: Layer }) => void): void
  on(event: 'people', fn: (people: Record<string, Person>) => void): void
  off(event: 'people', fn: (people: Record<string, Person>) => void): void
}

/** A document's comments, as one handle sees them */
export interface Comments {
  /** The threads, oldest first */
  readonly threads: CommentThread[]
  /** What this connection may do with them */
  readonly rights: CommentRights
  /** Called with the threads whenever they change, here or elsewhere */
  subscribe(listener: (threads: CommentThread[]) => void): () => void
  /** Opens a thread on some text; returns its id */
  create(anchor: CommentAnchor, body: string, claim?: ActorClaim): string
  /** Adds a comment to a thread; returns its id */
  reply(threadId: string, body: string, claim?: ActorClaim): string
  /** Changes the text of one of your comments */
  edit(threadId: string, commentId: string, body: string, claim?: ActorClaim): void
  /** Deletes a comment: it stays in the thread, emptied */
  remove(threadId: string, commentId: string, claim?: ActorClaim): void
  /** Resolves a thread, or opens it again */
  resolve(threadId: string, resolved?: boolean, claim?: ActorClaim): void
  /**
   * The comments of one text field, for its editor: give it to `Textbit.Root`
   * as `comments`. The same object every time for one path.
   */
  field(path: string[]): TBComments
}

export class CommentsOfHandle implements Comments {
  private listeners = new Set<(threads: CommentThread[]) => void>()
  private cached: CommentThread[] | undefined
  private stop: () => void = () => undefined
  private fields = new Map<string, TBComments>()

  constructor(private readonly host: CommentsHost, private readonly principal: () => Principal | undefined) {
    host.on('rebuilt', this.rebuilt)
    host.on('people', this.renamed)
  }

  private readonly nameOf = (key: string) => this.host.people[key]?.name

  // Always the handle's current comments: after a refusal they are replaced at once
  private get root(): Y.Node {
    return this.host.commentsDoc.get(COMMENTS)
  }

  get threads(): CommentThread[] {
    // Kept only while followed: nothing else says when it is out of date
    if (!this.listeners.size) {
      return readThreads(this.root, this.nameOf)
    }
    this.cached ??= readThreads(this.root, this.nameOf)
    return this.cached
  }

  get rights(): CommentRights {
    return this.host.capabilities.comments ?? 'none'
  }

  subscribe(listener: (threads: CommentThread[]) => void): () => void {
    if (!this.listeners.size) {
      this.observe()
    }
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
      if (!this.listeners.size) {
        this.stop()
      }
    }
  }

  create(anchor: CommentAnchor, body: string, claim?: ActorClaim): string {
    const id = crypto.randomUUID()
    this.write(claim, (who) => addThread(this.root, {
      id, ...who, at: Date.now(), anchor, comment: { id: crypto.randomUUID(), body }
    }))
    return id
  }

  reply(threadId: string, body: string, claim?: ActorClaim): string {
    const id = crypto.randomUUID()
    this.write(claim, (who) => addReply(this.root, threadId, { id, ...who, at: Date.now(), body }))
    return id
  }

  edit(threadId: string, commentId: string, body: string, claim?: ActorClaim): void {
    this.write(claim, () => editComment(this.root, threadId, commentId, body, Date.now()))
  }

  remove(threadId: string, commentId: string, claim?: ActorClaim): void {
    this.write(claim, () => deleteComment(this.root, threadId, commentId, Date.now()))
  }

  resolve(threadId: string, resolved = true, claim?: ActorClaim): void {
    this.write(claim, (who) => setResolved(this.root, threadId, resolved ? { by: who.author, at: Date.now() } : null))
  }

  field(path: string[]): TBComments {
    const key = path.join('\u0000')
    let scoped = this.fields.get(key)
    if (!scoped) {
      const inField = (thread: CommentThread) => thread.anchor.path.join('\u0000') === key
      const threads = () => this.threads.filter(inField)
      const rights = () => this.rights
      scoped = {
        get threads() {
          return threads()
        },
        get rights() {
          return rights()
        },
        subscribe: (listener) => this.subscribe((threads) => listener(threads.filter(inField))),
        create: (anchor, body) => this.create({ ...anchor, path }, body),
        reply: (threadId, body) => this.reply(threadId, body),
        edit: (threadId, commentId, body) => this.edit(threadId, commentId, body),
        remove: (threadId, commentId) => this.remove(threadId, commentId),
        resolve: (threadId, resolved) => this.resolve(threadId, resolved)
      }
      this.fields.set(key, scoped)
    }
    return scoped
  }

  /** Stops following the document, for a released handle */
  destroy(): void {
    this.stop()
    this.listeners.clear()
    this.host.off('rebuilt', this.rebuilt)
    this.host.off('people', this.renamed)
  }

  // A write in the name of who is logged in, or of an agent working for them
  private write(
    claim: ActorClaim | undefined,
    change: (who: { author: string, onBehalfOf?: string }) => void
  ) {
    const principal = this.principal()
    if (!principal) {
      throw new Error('y-quorum: comments are written once the client is connected')
    }
    // By key: the server keeps the names, the agent's as it claims it
    const person = actorKey(principal)
    const who = claim
      ? { author: actorKey({ kind: 'agent', id: claim.agent }), onBehalfOf: person }
      : { author: person }
    this.root.doc!.transact(() => change(who), claim ? this.host.claimOrigin(claim) : undefined)
  }

  private observe() {
    const root = this.root
    const changed = () => this.tell()
    root.observeDeep(changed)
    this.stop = () => root.unobserveDeep(changed)
  }

  private tell() {
    this.cached = undefined
    const threads = this.threads
    for (const listener of [...this.listeners]) {
      listener(threads)
    }
  }

  // Names arrived for keys the threads use
  private renamed = () => {
    if (this.listeners.size) {
      this.tell()
    }
  }

  // The handle's document was replaced: follow the new one
  private rebuilt = ({ layer }: { layer: Layer }) => {
    if (layer !== 'comments') {
      return
    }
    const following = this.listeners.size > 0
    this.stop()
    this.cached = undefined
    if (following) {
      this.observe()
      this.tell()
    }
  }
}
