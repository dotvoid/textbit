import type { CommentThread } from '@dotvoid/y-quorum-client/model'
import type { Storage } from '../types'

/**
 * A document as JSON, as a host is given it: the content and the comments.
 * Records and versions are not here: they are read from the log, the stream
 * every store keeps, where each is stored with the change it belongs to.
 */
export interface HostDocument {
  /** Its type */
  type: string
  /** Its content as JSON, as the type describes it */
  content: Record<string, unknown>
  /** Its comment threads, for a type that has comments */
  comments?: CommentThread[]
}

/** Where the JSON a host is given stands */
export interface HostVersion {
  /** The log position it is at: within one incarnation, a later one is newer */
  seq: number
  /**
   * Made anew when the document is: after a delete and a create, seq starts
   * over, so JSON of another incarnation always replaces what is kept
   */
  incarnation: string
}

/** Where a host keeps the JSON it is given: an export, never read back */
export interface HostStore {
  /**
   * The document as JSON: a while after it last changed (the server's
   * `settleAfter`), and when it is unloaded. With more than one node, a node
   * that lost the document may still store: keep `version` beside the JSON
   * and store only what is newer, or of another incarnation.
   */
  store(namespace: string, id: string, document: HostDocument, version: HostVersion): Promise<void>
  /** Deletes a document's JSON, or a whole namespace's, when the server deletes them */
  delete(namespace: string, id?: string): Promise<void>
}

/**
 * Storage that also gives a host each document as JSON, to keep for its own
 * use: listing, search, a feed of changes, its own API. The documents are kept
 * in `storage`, Y.js state and log, and that is where a change is when the
 * client is told it is saved: `sqlite(path)` on one node, `postgres` on
 * several. The JSON is an export: nothing is ever made from it. It goes to the
 * host a while after each change, again after a failure, and when a document
 * is unloaded. To make a document from JSON, use `server.create`.
 */
export function host(store: HostStore, { cache }: { cache: Storage }): Storage {
  // What each document was last given at: the same JSON is not stored twice,
  // so a document opened only to read costs the host nothing. After a
  // restart, each is given once.
  const given = new Map<string, string>()
  const give = async (document: Parameters<NonNullable<Storage['settled']>>[0]) => {
    const key = `${document.namespace}\u0000${document.id}`
    const at = `${document.incarnation}\u0000${document.seq}`
    if (given.get(key) === at) {
      return
    }
    await store.store(document.namespace, document.id, {
      type: document.type,
      content: document.json,
      ...(document.comments.length ? { comments: document.comments } : {})
    }, { seq: document.seq, incarnation: document.incarnation })
    given.set(key, at)
  }
  return {
    ...cache,
    settled: async (document) => {
      await cache.settled?.(document)
      await give(document)
    },
    unloaded: async (document) => {
      await cache.unloaded?.(document)
      await give(document)
    },
    delete: async (namespace, id, by) => {
      for (const key of [...given.keys()]) {
        if (id === undefined ? key.startsWith(`${namespace}\u0000`) : key === `${namespace}\u0000${id}`) {
          given.delete(key)
        }
      }
      // The documents first: a failure between leaves JSON of a deleted
      // document, never a document whose JSON is gone
      await cache.delete(namespace, id, by)
      await store.delete(namespace, id)
    }
  }
}
