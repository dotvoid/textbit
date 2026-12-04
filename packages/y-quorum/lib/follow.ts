// Following the stream as one consumer: changes handed over in order, the
// position kept in the store after each batch the handler took, so a consumer
// that stops goes on where it was. At least once: a batch the handler failed
// on is handed over again; change ids say when one was seen before.
//
// One process follows a consumer at a time, holding it in the store; the
// others wait, and take over when it stops or stops renewing. A follower reads
// when the store in its own process writes, or when `wake` says so, and
// otherwise looks every `idle` milliseconds, as a safety net.
import { randomUUID } from 'node:crypto'
import { signalOf } from './storage/signal'
import type { Change, Storage } from './types'

/** How `follow` follows the stream */
export interface FollowOptions {
  /** Only this namespace's changes, e.g. for one tenant's webhooks */
  namespace?: string
  /** Changes handed over at most at once. Default: 500. */
  limit?: number
  /**
   * Milliseconds between looks when nothing woke it. Writes through the
   * store in this process wake it at once; writes from other processes only
   * through `wake`, or at the next look. Default: 5000.
   */
  idle?: number
  /**
   * Milliseconds before handing over again a batch the handler failed on;
   * doubles up to a minute. Default: 1000.
   */
  retry?: number
  /**
   * Milliseconds a process holds the consumer without renewing it; renewed
   * every third of it. Another process takes over once it runs out. Default: 15000.
   */
  hold?: number
  /**
   * Wakes the follower from outside, e.g. on a Postgres notification (see the
   * `notify` option of `postgres`): called with a listener, answers a
   * function that stops it
   */
  wake?: (listener: () => void) => () => void
  /** Hears what failed: the handler, or the store */
  onError?: (error: unknown) => void
}

/** A consumer followed by this process, until stopped */
export interface Following {
  /** Whether this process holds the consumer now: the others wait */
  readonly holding: boolean
  /** Stops once the batch under way is done, and lets the consumer go for another process */
  stop(): Promise<void>
}

/**
 * Follows the stream as `consumer`, from the position kept for it, handing
 * each batch of changes to `handle`. Needs a store that keeps the stream and
 * positions: `sqlite`, `postgres` or `memory`. Running it in every replica of
 * a host is safe: one follows, the others wait.
 */
export function follow(
  storage: Storage,
  consumer: string,
  handle: (changes: Change[]) => void | Promise<void>,
  {
    namespace, limit = 500, idle = 5000, retry = 1000, hold = 15_000, wake, onError
  }: FollowOptions = {}
): Following {
  if (!storage.changes || !storage.position || !storage.keepPosition) {
    throw new Error('y-quorum: following needs a store that keeps the stream and positions')
  }
  const { changes, position, keepPosition, holdConsumer, releaseConsumer } = storage
  // This process, as the store tells holders apart
  const holder = randomUUID()
  let stopped = false
  let holding = false
  let heldAt = -Infinity
  // Where it is, once read from the store: kept here after each batch
  let at: string | undefined
  let known = false
  // Woken while busy: the next sleep is skipped
  let woken = false
  let wakeNow: (() => void) | undefined
  const awake = () => {
    woken = true
    wakeNow?.()
  }
  const sleep = (ms: number) => new Promise<void>((resolve) => {
    if (woken || stopped) {
      woken = false
      resolve()
      return
    }
    const done = () => {
      clearTimeout(timer)
      wakeNow = undefined
      woken = false
      resolve()
    }
    const timer = setTimeout(done, ms)
    timer.unref?.()
    wakeNow = done
  })
  // Writes in this process wake a holder; one waiting has nothing to read yet
  const offSignal = signalOf(storage)?.on(() => {
    if (holding) {
      awake()
    }
  })
  const offWake = wake?.(() => {
    if (holding) {
      awake()
    }
  })

  // Holds the consumer, renewing it every third of `hold`: one held elsewhere is waited for
  async function held(): Promise<boolean> {
    if (!holdConsumer) {
      holding = true
      return true
    }
    if (!holding || performance.now() - heldAt > hold / 3) {
      const now = performance.now()
      const got = await holdConsumer(consumer, holder, hold)
      if (got && !holding) {
        // Taken over: where the last holder left off is in the store
        known = false
      }
      holding = got
      heldAt = got ? now : -Infinity
    }
    return holding
  }

  const running = (async () => {
    let failing = retry
    while (!stopped) {
      try {
        if (!(await held())) {
          await sleep(idle)
          continue
        }
        if (!known) {
          at = await position(consumer)
          known = true
        }
        const read = await changes(at, limit, namespace !== undefined ? { namespace } : undefined)
        if (!read.changes.length) {
          // Back before the hold runs out, to renew it
          await sleep(holdConsumer ? Math.min(idle, hold / 3) : idle)
          continue
        }
        await handle(read.changes)
        if (!(await keepPosition(consumer, read.next, holdConsumer ? holder : undefined))) {
          // Another process took it over meanwhile: it goes on from what the store says
          holding = false
          known = false
          continue
        }
        at = read.next
        failing = retry
      } catch (error) {
        onError?.(error)
        // Where it is is read again: the batch may not have been kept
        known = false
        await sleep(failing)
        failing = Math.min(failing * 2, 60_000)
      }
    }
  })()

  return {
    get holding() {
      return holding
    },
    stop: async () => {
      stopped = true
      wakeNow?.()
      await running
      offSignal?.()
      offWake?.()
      if (holding && releaseConsumer) {
        holding = false
        await releaseConsumer(consumer, holder).catch((error: unknown) => onError?.(error))
      }
    }
  }
}
