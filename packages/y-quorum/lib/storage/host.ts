import type { CommentThread } from '@dotvoid/y-quorum-client/model'
import type { Storage } from '../types'

/** A document as a host keeps it in JSON */
export interface HostDocument {
  type: string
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

/** A host's own store, in JSON */
export interface HostStore {
  /** A document as the host keeps it */
  load(namespace: string, id: string): Promise<HostDocument | undefined>
  /**
   * The document as JSON: a while after it last changed (the server's
   * `settleAfter`), and when it is unloaded. With more than one node, a node
   * that lost the document may still store: keep `version` beside the JSON
   * and store only what is newer, or of another incarnation.
   */
  store(namespace: string, id: string, document: HostDocument, version: HostVersion): Promise<void>
  /** Deletes a document, or a whole namespace: without it, the server would seed it again */
  delete(namespace: string, id?: string): Promise<void>
}

/**
 * Storage for a host that keeps documents as JSON in its own database. Y.js
 * state and the log are kept in `cache`, which a change is in when the client
 * is told it is saved: `sqlite(path)` on one node, `postgres` on several. Only
 * with `memory()`, chosen knowingly, is a saved change lost in a crash before
 * the JSON reaches the host. A document the cache lacks is seeded from the
 * host's JSON. The JSON goes back to the host a while after each change, again
 * after a failure, and when a document is unloaded.
 */
export function host(store: HostStore, { cache }: { cache: Storage }): Storage {
  const give = (document: Parameters<NonNullable<Storage['settled']>>[0]) =>
    store.store(document.namespace, document.id, {
      type: document.type,
      content: document.json,
      ...(document.comments.length ? { comments: document.comments } : {})
    }, { seq: document.seq, incarnation: document.incarnation })
  return {
    ...cache,
    seed: async (namespace, id) => (await cache.seed?.(namespace, id)) ?? store.load(namespace, id),
    settled: async (document) => {
      await cache.settled?.(document)
      await give(document)
    },
    unloaded: async (document) => {
      await cache.unloaded?.(document)
      await give(document)
    },
    delete: async (namespace, id) => {
      // The cache first: a failure between leaves JSON the next read seeds
      // from, never a cache the host no longer has
      await cache.delete(namespace, id)
      await store.delete(namespace, id)
    }
  }
}
