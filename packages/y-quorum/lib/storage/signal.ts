// A store tells those following its stream in the same process, at once, that
// it has written something the stream will give: they read now, rather than
// at their next look.
import type { Storage } from '../types'

const SIGNAL = Symbol.for('y-quorum.stream-signal')

// The writes the stream gives
type Writes = 'create' | 'append' | 'appendRecord' | 'addVersion' | 'appendHistory' | 'delete'
type Pruning = Parameters<NonNullable<Storage['prune']>>

/** Listeners to a store's writes */
export class StreamSignal {
  private readonly listeners = new Set<() => void>()

  /** Calls `listener` after each write; answers a function that stops it */
  on(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Something was written */
  stored(): void {
    for (const listener of this.listeners) {
      listener()
    }
  }
}

/** The signal a store gives, when it gives one */
export function signalOf(storage: Storage): StreamSignal | undefined {
  return (storage as Partial<Record<typeof SIGNAL, StreamSignal>>)[SIGNAL]
}

/** A store passing on the signal of another it wraps */
export function withSignalOf<T extends Storage>(storage: T, from: Storage): T {
  const signal = signalOf(from)
  return signal ? Object.assign(storage, { [SIGNAL]: signal }) : storage
}

/**
 * The store, giving a signal after each write the stream will give, and
 * calling `after` too, e.g. to tell other processes
 */
export function signalling<T extends Storage>(store: T, after?: () => void): T {
  const signal = new StreamSignal()
  const done = <R>(result: R): R => {
    signal.stored()
    after?.()
    return result
  }
  // The store's own writes, taken before they are replaced
  const { create, append, appendRecord, addVersion, appendHistory, delete: remove, prune } = store
  type Write<K extends Writes> = Parameters<Storage[K]>
  return Object.assign(store, {
    create: async (...args: Write<'create'>) => done(await create(...args)),
    append: async (...args: Write<'append'>) => done(await append(...args)),
    appendRecord: async (...args: Write<'appendRecord'>) => done(await appendRecord(...args)),
    addVersion: async (...args: Write<'addVersion'>) => done(await addVersion(...args)),
    appendHistory: async (...args: Write<'appendHistory'>) => done(await appendHistory(...args)),
    delete: async (...args: Write<'delete'>) => done(await remove(...args)),
    ...(prune ? { prune: async (...args: Pruning) => done(await prune(...args)) } : {}),
    [SIGNAL]: signal
  })
}
