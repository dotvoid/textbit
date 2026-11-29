import { follow } from '../follow'
import { withSignalOf } from './signal'
import { randomUUID } from 'node:crypto'
import type { Layer } from '@dotvoid/y-quorum-client/protocol'
import type { Checkpoint, CreatedAs, Storage } from '../types'

/**
 * What the adapter needs of object storage. Small, so a host plugs in whatever
 * it has. With `@aws-sdk/client-s3`, for S3, MinIO, R2 and the like:
 *
 * ```ts
 * import {
 *   S3Client, PutObjectCommand, GetObjectCommand, ListObjectsV2Command,
 *   DeleteObjectsCommand, NoSuchKey
 * } from '@aws-sdk/client-s3'
 *
 * const client = new S3Client({}) // for MinIO: { endpoint, forcePathStyle: true }
 * const Bucket = 'documents'
 * const bucket: S3Bucket = {
 *   put: async (Key, Body) => {
 *     await client.send(new PutObjectCommand({ Bucket, Key, Body }))
 *   },
 *   get: async (Key) => {
 *     try {
 *       const object = await client.send(new GetObjectCommand({ Bucket, Key }))
 *       return await object.Body?.transformToByteArray()
 *     } catch (error) {
 *       if (error instanceof NoSuchKey) {
 *         return undefined
 *       }
 *       throw error
 *     }
 *   },
 *   delete: async (Prefix) => {
 *     let ContinuationToken: string | undefined
 *     do {
 *       const list = await client.send(
 *         new ListObjectsV2Command({ Bucket, Prefix, ContinuationToken })
 *       )
 *       const Objects = (list.Contents ?? []).map(({ Key }) => ({ Key }))
 *       if (Objects.length) {
 *         await client.send(new DeleteObjectsCommand({ Bucket, Delete: { Objects } }))
 *       }
 *       ContinuationToken = list.NextContinuationToken
 *     } while (ContinuationToken)
 *   }
 * }
 * const storage = s3(postgres(pool), bucket)
 * ```
 */
export interface S3Bucket {
  /** Stores an object, replacing one with the same key */
  put(key: string, body: Uint8Array): Promise<void>
  /** The object, or nothing when there is none */
  get(key: string): Promise<Uint8Array | undefined>
  /** Deletes every object whose key starts with `prefix` */
  delete(prefix: string): Promise<void>
}

/** What `s3` takes besides the storage and the bucket */
export interface S3Options {
  /** What every key starts with. Default: `y-quorum`. */
  prefix?: string
  /** Attribution maps from this many bytes are kept in the bucket. Default: 16 KiB. */
  inline?: number
  /**
   * Milliseconds between looks at the stream for deleted documents whose
   * objects may still be in the bucket, a delete there having failed: they are
   * deleted again until it gets through. Needs an inner storage that keeps the
   * stream and positions, as `sqlite` and `postgres` do. Default: 30000.
   */
  sweepEvery?: number
}

// What the inner storage keeps in a blob's place starts with one of these, so
// a reference is never taken for bytes or bytes for a reference
const INLINE = 0
const REFERENCE = 1

/**
 * Keeps the large blobs of another storage in object storage: checkpoint states,
 * large attribution maps and version states. The inner storage keeps a
 * reference in their place, and everything else: the log, records, history,
 * claims and leases. Keys are `<prefix>/<namespace>/<id>/...`, so deleting a
 * document or a namespace deletes its objects by prefix.
 */
export function s3(inner: Storage, bucket: S3Bucket, options: S3Options = {}): Storage {
  const prefix = options.prefix ?? 'y-quorum'
  const inline = options.inline ?? 16 * 1024
  // Encoded, so a `/` in an id cannot reach into another document's keys
  const folder = (namespace: string, id?: string) => {
    const document = id === undefined ? '' : `${encodeURIComponent(id)}/`
    return `${prefix}/${encodeURIComponent(namespace)}/${document}`
  }
  // Where the objects of the checkpoint each document is at are, as far as
  // this process knows: deleted once a later checkpoint is stored
  const checkpointAt = new Map<string, string>()
  const docKey = (namespace: string, id: string) => `${namespace}\u0000${id}`

  // Deleting reaches the bucket in the end: every document deleted, as the
  // stream says, has its objects deleted, again until that gets through. Ids
  // are never used again, so deleting a deleted one's objects twice does no harm.
  const sweeping = inner.changes && inner.position && inner.keepPosition
    ? follow(inner, `${prefix}:deleted-objects`, async (changes) => {
      for (const change of changes) {
        if (change.kind === 'deleted') {
          await bucket.delete(folder(change.namespace, change.document))
        }
      }
    }, { idle: options.sweepEvery ?? 30_000, retry: options.sweepEvery ?? 30_000 })
    : undefined

  async function put(key: string, body: Uint8Array) {
    await bucket.put(key, body)
    return tagged(REFERENCE, new TextEncoder().encode(key))
  }

  async function resolve(kept: Uint8Array) {
    const body = kept.subarray(1)
    // An adapter may keep a missing content state as no bytes at all
    if (!kept.length) {
      return kept
    }
    if (kept[0] === INLINE) {
      return new Uint8Array(body)
    }
    const key = new TextDecoder().decode(body)
    const object = await bucket.get(key)
    if (!object) {
      throw new MissingObject(key)
    }
    return object
  }

  // Old checkpoints' objects nothing points at any more, still to be deleted
  const stale = new Set<string>()

  async function letGoOfStale() {
    for (const prefix of [...stale]) {
      try {
        await bucket.delete(prefix)
        stale.delete(prefix)
      } catch {
        // Kept, and tried again: the checkpoint that made it stale stands
      }
    }
  }

  /**
   * Moves a checkpoint's blobs to the bucket, under a folder of their own: its
   * log position and a random part. No other write ever puts objects there, so
   * deleting it after a failed write deletes only what that write put, never
   * a checkpoint something points at.
   */
  async function store(namespace: string, id: string, checkpoint: Checkpoint, seq: number) {
    const base = `${folder(namespace, id)}checkpoint/${seq}-${randomUUID()}/`
    const states: Checkpoint['states'] = {}
    const attributions: NonNullable<Checkpoint['attributions']> = {}
    await Promise.all([
      ...entries(checkpoint.states).map(async ([layer, state]) => {
        states[layer] = await put(`${base}${layer}`, state)
      }),
      ...entries(checkpoint.attributions ?? {}).map(async ([layer, map]) => {
        attributions[layer] = map.length >= inline
          ? await put(`${base}attributions/${layer}`, map)
          : tagged(INLINE, map)
      })
    ])
    return {
      base,
      stored: {
        ...checkpoint,
        states,
        ...(checkpoint.attributions ? { attributions } : {})
      }
    }
  }

  // The folder a stored checkpoint's objects are in, read from a reference it keeps
  function baseOf(checkpoint: Checkpoint): string | undefined {
    for (const kept of [...Object.values(checkpoint.states), ...Object.values(checkpoint.attributions ?? {})]) {
      if (kept?.length && kept[0] === REFERENCE) {
        const key = new TextDecoder().decode(kept.subarray(1))
        return /^(.*\/checkpoint\/[^/]+\/)/.exec(key)?.[1]
      }
    }
    return undefined
  }

  async function fetch(checkpoint: Checkpoint) {
    const states: Checkpoint['states'] = {}
    const attributions: NonNullable<Checkpoint['attributions']> = {}
    await Promise.all([
      ...entries(checkpoint.states).map(async ([layer, kept]) => {
        states[layer] = await resolve(kept)
      }),
      ...entries(checkpoint.attributions ?? {}).map(async ([layer, kept]) => {
        attributions[layer] = await resolve(kept)
      })
    ])
    return {
      ...checkpoint,
      states,
      ...(checkpoint.attributions ? { attributions } : {})
    }
  }

  async function load(namespace: string, id: string, again = true): ReturnType<Storage['load']> {
    const stored = await inner.load(namespace, id)
    if (!stored?.checkpoint) {
      return stored
    }
    try {
      const checkpoint = { ...await fetch(stored.checkpoint), seq: stored.checkpoint.seq }
      const base = baseOf(stored.checkpoint)
      if (base) {
        checkpointAt.set(docKey(namespace, id), base)
      }
      return { ...stored, checkpoint }
    } catch (error) {
      // Another node checkpointed between reading the reference and the
      // object, and deleted the old objects: what is stored now is newer
      if (again && error instanceof MissingObject) {
        return load(namespace, id, false)
      }
      throw error
    }
  }

  const passed = <K extends Exclude<keyof Storage, 'fencing'>>(name: K) => {
    const method = inner[name]
    return method ? { [name]: method.bind(inner) } as Pick<Storage, K> : {}
  }

  // Its followers are woken by the inner store's writes
  return withSignalOf({
    // What the inner store keeps that has no blobs passes straight through
    ...passed('clientHolder'),
    ...passed('lease'),
    ...passed('heartbeat'),
    ...passed('leaseOf'),
    ...passed('holdersIn'),
    ...passed('releaseLease'),
    ...(inner.fencing ? { fencing: true } : {}),
    ...passed('prune'),
    ...passed('changes'),
    ...passed('position'),
    ...passed('keepPosition'),
    ...passed('holdConsumer'),
    ...passed('releaseConsumer'),
    ...passed('settled'),
    ...passed('unloaded'),
    close: async () => {
      await sweeping?.stop()
      await inner.close?.()
    },
    addPeople: (namespace, id, people) => inner.addPeople(namespace, id, people),
    people: (namespace, id) => inner.people(namespace, id),
    erasePerson: (key) => inner.erasePerson(key),
    load: (namespace, id) => load(namespace, id),
    create: async (namespace, id, meta, checkpoint) => {
      const { base, stored } = await store(namespace, id, checkpoint, 0)
      let created: CreatedAs
      try {
        created = await inner.create(namespace, id, meta, stored)
      } catch (error) {
        await bucket.delete(base).catch(() => undefined)
        throw error
      }
      if (created !== 'created') {
        // What was put for this one goes; the existing one's objects, in
        // folders of their own, are untouched
        await bucket.delete(base).catch(() => undefined)
        return created
      }
      checkpointAt.set(docKey(namespace, id), base)
      return created
    },
    append: (namespace, id, entries, epoch, records) => inner.append(namespace, id, entries, epoch, records),
    checkpoint: async (namespace, id, checkpoint, seq, epoch) => {
      const { base: written, stored } = await store(namespace, id, checkpoint, seq)
      try {
        await inner.checkpoint(namespace, id, stored, seq, epoch)
      } catch (error) {
        // Nothing points at what was just put: it goes, or it would stay for good
        await bucket.delete(written).catch(() => undefined)
        throw error
      }
      // Only once the inner storage points at the new objects are the old ones
      // let go; what could not be deleted is tried again at the next checkpoint
      const key = docKey(namespace, id)
      const before = checkpointAt.get(key)
      checkpointAt.set(key, written)
      if (before !== undefined && before !== written) {
        stale.add(before)
      }
      await letGoOfStale()
    },
    appendRecord: (namespace, id, record, epoch) => inner.appendRecord(namespace, id, record, epoch),
    log: (namespace, id, from) => inner.log(namespace, id, from),
    addVersion: async (namespace, id, version, state, epoch) => {
      const key = `${folder(namespace, id)}versions/${encodeURIComponent(version.id)}`
      try {
        await inner.addVersion(namespace, id, version, await put(key, state), epoch)
      } catch (error) {
        await bucket.delete(key).catch(() => undefined)
        throw error
      }
    },
    appendHistory: (namespace, id, entries, epoch) => inner.appendHistory(namespace, id, entries, epoch),
    history: (namespace, id, from, limit) => inner.history(namespace, id, from, limit),
    versionState: async (namespace, id, versionId) => {
      const kept = await inner.versionState(namespace, id, versionId)
      return kept && resolve(kept)
    },
    claimClient: (namespace, id, client, principal) =>
      inner.claimClient(namespace, id, client, principal),
    delete: async (namespace, id, by) => {
      // The references first: a failure between leaves objects nothing points
      // at, never a reference to nothing
      await inner.delete(namespace, id, by)
      for (const key of [...checkpointAt.keys()]) {
        const gone = id !== undefined
          ? key === docKey(namespace, id)
          : key.startsWith(`${namespace}\u0000`)
        if (gone) {
          checkpointAt.delete(key)
        }
      }
      await bucket.delete(folder(namespace, id))
    }
  }, inner)
}

class MissingObject extends Error {
  constructor(key: string) {
    super(`y-quorum: no object ${key} in the bucket`)
    this.name = 'MissingObject'
  }
}

function tagged(tag: number, body: Uint8Array) {
  const kept = new Uint8Array(body.length + 1)
  kept[0] = tag
  kept.set(body, 1)
  return kept
}

function entries(parts: Partial<Record<Layer, Uint8Array>>) {
  return (Object.entries(parts) as Array<[Layer, Uint8Array | undefined]>)
    .filter((part): part is [Layer, Uint8Array] => part[1] !== undefined)
}
