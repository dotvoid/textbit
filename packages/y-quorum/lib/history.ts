// The history: who changed what and why, as a chain nobody can quietly
// rewrite. The owner folds the log's writes into entries, one actor,
// connection and layer at a time, and chains them with SHA-256: each entry's
// hash covers its fields, a hash of its change, and the hash before it. An
// export is JSON Lines that `verifyHistory` checks with nothing but itself.
import { createHash, verify, type KeyObject } from 'node:crypto'
import type { Layer } from '@dotvoid/y-quorum-client/protocol'

/** What a history entry did */
export type HistoryKind =
  'edit' | 'accept' | 'reject' | 'restore' | 'repair' | 'review' | 'record' | 'signature'

/**
 * Who acted, as the log and the chain keep it: by key only, e.g.
 * `person:alice`, never by name. Names are kept apart, in the document's
 * register of people, so what is stored proves who did what without holding
 * who they are, and a person can be erased from the register.
 */
export interface ActorKeys {
  /** Who acted, e.g. `agent:drafter` */
  by: string
  /** The person an agent or service acted for */
  onBehalfOf?: string
  /** The agent's run, when it named one */
  run?: string
  /** As the agent claimed it */
  model?: string
}

/** One entry of a document's history: writes of one actor, folded, in the chain */
export interface HistoryEntry {
  /** The document, `namespace/id` */
  doc: string
  /** Its place in the history, from 1 */
  seq: number
  /** The log positions of the writes it folds */
  from: number
  /** The last log position it folds */
  to: number
  /** The layer the writes changed */
  layer: Layer
  /** When its first and last writes were stored */
  at: number
  /** When its last write was stored */
  until: number
  /** Who wrote them, by key */
  actor: ActorKeys
  /** The connection the writes came over, when there was one */
  connection?: string
  /** What sort of change it is */
  kind: HistoryKind
  /** What it refers to, e.g. the version a restore restored */
  refs?: Record<string, string>
  /** The writes, merged into one Y.js update; may be removed later, the hash stays */
  payload?: Uint8Array
  /** SHA-256 of the payload, hex */
  payloadHash: string
  /** The hash of the entry before, or of nothing for the first */
  prevHash: string
  /** SHA-256 over the entry, hex */
  hash: string
}

/** The hash before the first entry */
export const GENESIS = '0'.repeat(64)

export function sha256(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex')
}

/** JSON with keys in order and nothing undefined: the same text for the same value, always */
export function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(',')}]`
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, field]) => field !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([key, field]) => `${JSON.stringify(key)}:${canonical(field)}`).join(',')}}`
}

/** The hash of an entry: its fields, the hash of its payload, and the hash before it */
export function hashOf(entry: Omit<HistoryEntry, 'hash' | 'payload'>): string {
  return sha256(canonical(entry))
}

/** An entry in the chain, after the one with `prevHash` */
export function seal(fields: Omit<HistoryEntry, 'hash' | 'payloadHash' | 'prevHash'>, prevHash: string): HistoryEntry {
  const { payload, ...rest } = fields
  const unsealed = { ...rest, payloadHash: sha256(payload ?? new Uint8Array()), prevHash }
  return { ...unsealed, ...(payload ? { payload } : {}), hash: hashOf(unsealed) }
}

/** What a signature entry signs: the document, and the head of its history */
export function signedHead(doc: string, seq: number, hash: string): Uint8Array {
  return new TextEncoder().encode(`${doc}\n${seq}\n${hash}`)
}

/** An entry as a line of JSON, its payload base64 */
export function toJSONLine(entry: HistoryEntry): string {
  const { payload, ...rest } = entry
  return canonical({ ...rest, ...(payload ? { payload: Buffer.from(payload).toString('base64') } : {}) })
}

/** What checking an export found */
export type Verification =
  | {
    /** The chain holds together */
    ok: true
    /** How many entries were checked */
    entries: number
    /** The hash of the last entry */
    head: string
    /** The last entry a checked signature vouches for, 0 for none */
    signedThrough: number
  }
  | {
    /** The chain is broken */
    ok: false
    /** How many entries were checked */
    entries: number
    /** The entry where it breaks */
    seq: number
    /** What is wrong there */
    reason: string
  }

/**
 * Checks an exported history: every payload against its hash, every entry
 * against its hash, every entry against the one before, and that together
 * they cover the log without a gap. Entries whose payload was removed are
 * checked by the hash they kept.
 *
 * Given `keys`, every signature is checked. A chain without signatures, or
 * with some taken out, still holds together, so `requireSigned` fails unless
 * the history ends in a signature: then nothing in it can be rewritten
 * without the key. What it cannot show is a history cut short at an earlier
 * signature; for that, keep the head somewhere the store's owner cannot reach.
 */
export function verifyHistory(lines: string | string[], options?: VerifyOptions): Verification
export function verifyHistory(lines: AsyncIterable<string>, options?: VerifyOptions): Promise<Verification>
export function verifyHistory(
  lines: string | string[] | AsyncIterable<string>,
  options: VerifyOptions = {}
): Verification | Promise<Verification> {
  if (typeof lines !== 'string' && !Array.isArray(lines)) {
    return verifyAsync(lines, options)
  }
  const check = verifier(options)
  for (const line of Array.isArray(lines) ? lines : lines.split('\n')) {
    const failed = check.line(line)
    if (failed) {
      return failed
    }
  }
  return check.end()
}

/** What `verifyHistory` checks with */
export interface VerifyOptions {
  /** Public keys by key id: every signature is checked against them */
  keys?: Record<string, KeyObject | string>
  /** Fails unless the history ends in a signature checked with `keys` */
  requireSigned?: boolean
}

// An export read as it comes, never held whole
async function verifyAsync(lines: AsyncIterable<string>, options: VerifyOptions): Promise<Verification> {
  const check = verifier(options)
  for await (const chunk of lines) {
    // A stream may give lines, or text holding several
    for (const line of chunk.split('\n')) {
      const failed = check.line(line)
      if (failed) {
        return failed
      }
    }
  }
  return check.end()
}

// The checks, a line at a time: a failure as soon as one shows, the verdict at the end
function verifier(options: VerifyOptions) {
  let prev = GENESIS
  let checked = 0
  // The log positions covered so far: writes are folded in order, none left out
  let covered = 0
  let prevSeq = 0
  let signedThrough = 0
  let failed: Verification | undefined = options.requireSigned && !options.keys
    ? { ok: false, entries: 0, seq: 0, reason: 'There are no keys to check the signatures with' }
    : undefined
  const line = (text: string): Verification | undefined => {
    if (failed || !text.trim()) {
      return failed
    }
    const { payload, hash, ...rest } = JSON.parse(text) as Omit<HistoryEntry, 'payload'> & { payload?: string }
    const fail = (reason: string): Verification => {
      failed = { ok: false, entries: checked, seq: rest.seq, reason }
      return failed
    }
    if (rest.seq !== checked + 1) {
      return fail(`Entry ${checked + 1} is missing`)
    }
    if (rest.prevHash !== prev) {
      return fail('It does not follow the entry before')
    }
    if (payload !== undefined && sha256(Buffer.from(payload, 'base64')) !== rest.payloadHash) {
      return fail('Its change is not the one it was stored with')
    }
    if (hashOf(rest) !== hash) {
      return fail('It was changed after it was stored')
    }
    // A signature signs the entry right before it, with a key the reader may check
    if (rest.kind === 'signature') {
      if (rest.refs?.head !== prev || rest.refs?.signs !== String(prevSeq)) {
        return fail('It signs something other than the entry before it')
      }
      const key = options.keys?.[rest.refs?.keyId ?? '']
      if (options.keys && !key) {
        return fail(`It is signed with a key the reader does not have: ${rest.refs?.keyId}`)
      }
      if (key && (payload === undefined || !verify(null, signedHead(rest.doc, prevSeq, prev), key, Buffer.from(payload, 'base64')))) {
        return fail('Its signature does not hold')
      }
      signedThrough = key ? prevSeq : signedThrough
    }
    // Reviews, records and signatures take no log positions; everything else folds the next ones
    const aside = rest.kind === 'review' || rest.kind === 'record' || rest.kind === 'signature'
    if (aside ? rest.from !== covered || rest.to !== covered : rest.from !== covered + 1 || rest.to < rest.from) {
      return fail(`It does not take up where the entry before left off, at log position ${covered}`)
    }
    covered = aside ? covered : rest.to
    prev = hash
    prevSeq = rest.seq
    checked++
    return undefined
  }
  const end = (): Verification => {
    if (failed) {
      return failed
    }
    if (options.requireSigned && checked && signedThrough !== checked - 1) {
      return {
        ok: false,
        entries: checked,
        seq: signedThrough + 1,
        reason: signedThrough ? `Nothing signs the entries after ${signedThrough}` : 'Nothing is signed'
      }
    }
    return { ok: true, entries: checked, head: prev, signedThrough }
  }
  return { line, end }
}
