// What one namespace may take of a node, so no tenant crowds out the others.
// Counted per node, in memory.
import type { Quota, ServerOptions } from './types'

/** A namespace's quota: the host's, over the defaults */
export function quotaOf(options: ServerOptions, namespace: string): Quota {
  const given = typeof options.quota === 'function' ? options.quota(namespace) : options.quota
  return {
    documents: Math.max(1, Math.floor((options.maxDocuments ?? 10_000) / 10)),
    writesPerSecond: 200,
    documentBytes: 64 * 1024 * 1024,
    ...given
  }
}

/**
 * Writes a namespace may make, refilled every second: past them, a write waits
 * its turn rather than being refused, so fast writers are slowed and their
 * writes stay in the order they came.
 */
export class WriteBucket {
  private tokens: number
  private last = performance.now()
  private readonly waiting: Array<() => void> = []
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly perSecond: number) {
    this.tokens = perSecond
  }

  /** Nothing when the write may go now; else a promise kept when it may */
  take(): Promise<void> | undefined {
    this.refill()
    if (!this.waiting.length && this.tokens >= 1) {
      this.tokens -= 1
      return undefined
    }
    return new Promise((resolve) => {
      this.waiting.push(resolve)
      this.schedule()
    })
  }

  /** Whether it is full and nobody waits: forgettable */
  get idle(): boolean {
    this.refill()
    return !this.waiting.length && this.tokens >= this.perSecond
  }

  private refill() {
    const now = performance.now()
    this.tokens = Math.min(this.perSecond, this.tokens + (now - this.last) * this.perSecond / 1000)
    this.last = now
  }

  private schedule() {
    if (this.timer) {
      return
    }
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.refill()
      while (this.waiting.length && this.tokens >= 1) {
        this.tokens -= 1
        this.waiting.shift()!()
      }
      if (this.waiting.length) {
        this.schedule()
      }
    }, Math.max(1, Math.ceil(1000 / this.perSecond)))
  }
}
