// Following the stream as one consumer: changes handed over in order, the
// position kept in the store after each batch the handler took, so a consumer
// that stops goes on where it was. At least once: a batch the handler failed
// on is handed over again; change ids say when one was seen before.
import type { Change, Storage } from './types'

export interface FollowOptions {
  /** Only this namespace's changes, e.g. for one tenant's webhooks */
  namespace?: string
  /** Changes handed over at most at once. Default: 500. */
  limit?: number
  /** Milliseconds between looks when nothing is new. Default: 1000. */
  idle?: number
  /** Milliseconds before handing over again a batch the handler failed on; doubles up to a minute. Default: 1000. */
  retry?: number
  /** Hears what failed: the handler, or the store */
  onError?: (error: unknown) => void
}

/** A consumer following the stream, until stopped */
export interface Following {
  /** Stops once the batch under way is done */
  stop(): Promise<void>
}

/**
 * Follows the stream as `consumer`, from the position kept for it, handing
 * each batch of changes to `handle`. Needs a store that keeps the stream and
 * positions: `sqlite`, `postgres` or `memory`.
 */
export function follow(
  storage: Storage,
  consumer: string,
  handle: (changes: Change[]) => void | Promise<void>,
  { namespace, limit = 500, idle = 1000, retry = 1000, onError }: FollowOptions = {}
): Following {
  if (!storage.changes || !storage.position || !storage.keepPosition) {
    throw new Error('y-quorum: following needs a store that keeps the stream and positions')
  }
  const { changes, position, keepPosition } = storage
  let stopped = false
  let wake: (() => void) | undefined
  const sleep = (ms: number) => new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
    wake = () => {
      clearTimeout(timer)
      resolve()
    }
  })

  const running = (async () => {
    let failing = retry
    while (!stopped) {
      try {
        const from = await position(consumer)
        const read = await changes(from, limit, namespace !== undefined ? { namespace } : undefined)
        if (!read.changes.length) {
          await sleep(idle)
          continue
        }
        await handle(read.changes)
        await keepPosition(consumer, read.next)
        failing = retry
      } catch (error) {
        onError?.(error)
        await sleep(failing)
        failing = Math.min(failing * 2, 60_000)
      }
    }
  })()

  return {
    stop: async () => {
      stopped = true
      wake?.()
      await running
    }
  }
}
