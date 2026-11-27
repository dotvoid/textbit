// What an operator sees of a running server: a snapshot taken when asked, with
// no metrics library. Appends are timed where the server calls the store.
import { StaleLease, type ServerStats, type Storage } from './types'

// The latest appends timed, for percentiles
const KEPT = 1024

/** Counts and times what the store does for the server */
export class Measured {
  private times: number[] = []
  private next = 0
  appends = 0
  failed = 0
  stale = 0

  /** The store, with its appends timed and counted */
  wrap(storage: Storage): Storage {
    return new Proxy(storage, {
      get: (target, key, receiver) => {
        const value: unknown = Reflect.get(target, key, receiver)
        if (key !== 'append' || typeof value !== 'function') {
          return value
        }
        return async (...args: Parameters<Storage['append']>) => {
          const start = performance.now()
          try {
            return await (value as Storage['append']).apply(target, args)
          } catch (error) {
            this.failed++
            if (error instanceof StaleLease) {
              this.stale++
            }
            throw error
          } finally {
            this.appends++
            this.times[this.next] = performance.now() - start
            this.next = (this.next + 1) % KEPT
          }
        }
      }
    })
  }

  /** The appends part of a snapshot */
  appendStats(): ServerStats['appends'] {
    const sorted = [...this.times].sort((a, b) => a - b)
    const at = (share: number) => sorted.length
      ? Math.round(sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))] * 10) / 10
      : 0
    return { count: this.appends, failed: this.failed, stale: this.stale, p50: at(0.5), p99: at(0.99) }
  }
}

/** The namespaces with the most documents loaded and openings, at most `most` */
export function busiest(
  counts: Map<string, { documents: number, openings: number }>, most = 10
): ServerStats['namespaces'] {
  return [...counts].map(([namespace, count]) => ({ namespace, ...count }))
    .sort((a, b) => (b.documents + b.openings) - (a.documents + a.openings))
    .slice(0, most)
}
