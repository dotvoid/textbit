import type { DocumentRecord, Layer, Person, VersionInfo } from '@dotvoid/y-quorum-client/protocol'
import {
  StaleLease, changeId, type Change, type ChangeOf, type Checkpoint, type Lease, type LogEntry, type Storage,
  type WriteContext
} from '../types'
import type { Path } from '@dotvoid/y-quorum-client/model'
import { signalling } from './signal'
import type { ActorKeys, HistoryEntry } from '../history'

/**
 * What the adapter needs of a Postgres client: node-postgres's `Pool` and
 * PGlite both have it. Every call is one statement, so a pool may run each on
 * a different connection: nothing relies on a transaction spanning calls.
 */
export interface PostgresClient {
  /** Runs one statement with `$1`-style parameters */
  query(text: string, params?: unknown[]): Promise<{
    /** The rows it returned, by column name */
    rows: Array<Record<string, unknown>>
  }>
}

/** What `postgres` takes besides the client */
export interface PostgresOptions {
  /** The schema the tables live in, created when missing. Default: `y_quorum`. */
  schema?: string
  /**
   * Whether the adapter creates its schema and tables on first use. Default:
   * `true`. With `false`, run `postgresSchema()` in your own migrations, with
   * a role that may; the adapter then only checks the schema version.
   */
  createTables?: boolean
  /**
   * Whether each write is followed by a NOTIFY on `postgresChannel(schema)`,
   * empty, for followers in other processes to LISTEN to (see `follow`'s
   * `wake`). Sent after the write's own transaction, never in it: a NOTIFY
   * in a transaction takes a lock its whole database shares at commit. Default: false.
   */
  notify?: boolean
}

/** The channel a store told to `notify` notifies on, for LISTEN */
export function postgresChannel(schema = 'y_quorum'): string {
  return `${schema}_stream`
}

/** The version of the tables this adapter reads and writes */
export const POSTGRES_SCHEMA_VERSION = 2

/**
 * The statements that create the adapter's schema and tables, one by one, for
 * running in your own migrations. Each may run again: nothing is created twice.
 */
export function postgresSchema(options: Pick<PostgresOptions, 'schema'> = {}): string[] {
  const schema = quoted(options.schema)
  const t = (table: string) => `${schema}.${table}`
  // A row's place in the stream across documents: the transaction that wrote
  // it, and an order within. A reader reads only transactions older than the
  // oldest still open, `tx < pg_snapshot_xmin(pg_current_snapshot())`, in the
  // order of (tx, position): one committing later never lands behind it.
  const sequence = t('positions').replaceAll("'", "''")
  const stream = `position bigint NOT NULL DEFAULT nextval('${sequence}'),
      tx xid8 NOT NULL DEFAULT pg_current_xact_id()`
  return [
    `CREATE SCHEMA IF NOT EXISTS ${schema}`,
    `CREATE SEQUENCE IF NOT EXISTS ${t('positions')}`,
    `CREATE TABLE IF NOT EXISTS ${t('schema_version')} (version integer NOT NULL)`,
    `INSERT INTO ${t('schema_version')} (version)
      SELECT ${POSTGRES_SCHEMA_VERSION} WHERE NOT EXISTS (SELECT 1 FROM ${t('schema_version')})`,
    `CREATE TABLE IF NOT EXISTS ${t('documents')} (
      namespace text NOT NULL, id text NOT NULL,
      type text NOT NULL, incarnation text NOT NULL, created_at bigint NOT NULL,
      checkpoint_seq bigint NOT NULL, updated_at bigint NOT NULL,
      ${stream},
      PRIMARY KEY (namespace, id))`,
    // A checkpoint by part: a layer's state, `attributions:<layer>` or `reviewed`
    `CREATE TABLE IF NOT EXISTS ${t('checkpoint_parts')} (
      namespace text NOT NULL, id text NOT NULL, part text NOT NULL, state bytea NOT NULL,
      PRIMARY KEY (namespace, id, part))`,
    `CREATE TABLE IF NOT EXISTS ${t('log')} (
      namespace text NOT NULL, id text NOT NULL, seq bigint NOT NULL,
      at bigint NOT NULL, layer text NOT NULL, actor jsonb NOT NULL, body bytea NOT NULL,
      paths jsonb, context jsonb, epoch bigint, ${stream},
      PRIMARY KEY (namespace, id, seq))`,
    `CREATE TABLE IF NOT EXISTS ${t('records')} (
      namespace text NOT NULL, id text NOT NULL, seq bigint NOT NULL,
      kind text NOT NULL, at bigint NOT NULL, actor jsonb NOT NULL, on_behalf_of jsonb,
      data jsonb NOT NULL, record_id text, log_seq bigint NOT NULL, ${stream},
      PRIMARY KEY (namespace, id, seq))`,
    // `position` also keeps the order versions were added in, for versions at one seq
    `CREATE TABLE IF NOT EXISTS ${t('versions')} (
      namespace text NOT NULL, id text NOT NULL, version_id text NOT NULL,
      seq bigint NOT NULL, info jsonb NOT NULL, state bytea NOT NULL, ${stream},
      PRIMARY KEY (namespace, id, version_id))`,
    `CREATE TABLE IF NOT EXISTS ${t('history')} (
      namespace text NOT NULL, id text NOT NULL, seq bigint NOT NULL,
      entry jsonb NOT NULL, payload bytea, hash text NOT NULL, ${stream},
      PRIMARY KEY (namespace, id, seq))`,
    // Where each consumer of the stream is
    `CREATE TABLE IF NOT EXISTS ${t('consumers')} (
      consumer text PRIMARY KEY, position text, updated_at bigint NOT NULL,
      holder text, until bigint NOT NULL DEFAULT 0)`,
    `CREATE TABLE IF NOT EXISTS ${t('people')} (
      namespace text NOT NULL, id text NOT NULL, key text NOT NULL, person jsonb NOT NULL,
      PRIMARY KEY (namespace, id, key))`,
    // Ids once deleted, with when and by whom (a key): never used again
    `CREATE TABLE IF NOT EXISTS ${t('deleted')} (
      namespace text NOT NULL, id text NOT NULL, at bigint NOT NULL, by_ text,
      incarnation text NOT NULL, head_seq bigint, head_hash text, ${stream},
      PRIMARY KEY (namespace, id))`,
    // That the log was pruned up to a position, so a reader of the stream behind it knows
    `CREATE TABLE IF NOT EXISTS ${t('pruned')} (
      namespace text NOT NULL, id text NOT NULL, up_to bigint NOT NULL, at bigint NOT NULL,
      incarnation text NOT NULL, ${stream})`,
    ...['documents', 'log', 'records', 'versions', 'pruned', 'deleted', 'history'].map((table) =>
      `CREATE INDEX IF NOT EXISTS ${table}_stream ON ${t(table)} (tx, position)`),
    // One tenant's stream, read without the others'
    ...['documents', 'log', 'records', 'versions', 'pruned', 'deleted', 'history'].map((table) =>
      `CREATE INDEX IF NOT EXISTS ${table}_namespace_stream ON ${t(table)} (namespace, tx, position)`),
    `CREATE TABLE IF NOT EXISTS ${t('claims')} (
      namespace text NOT NULL, id text NOT NULL, client bigint NOT NULL,
      principal text NOT NULL,
      PRIMARY KEY (namespace, id, client))`,
    // A lease is held while its holder, as the instance that took it, is alive in `nodes`
    `CREATE TABLE IF NOT EXISTS ${t('leases')} (
      namespace text NOT NULL, id text NOT NULL,
      holder text NOT NULL, instance text NOT NULL, address text NOT NULL, epoch bigint NOT NULL,
      PRIMARY KEY (namespace, id))`,
    // A node's heartbeat: `until` in milliseconds by the database's clock, which every node shares.
    // Written in place every round, so its pages keep room for that.
    `CREATE TABLE IF NOT EXISTS ${t('nodes')} (
      id text PRIMARY KEY, instance text NOT NULL, until bigint NOT NULL) WITH (fillfactor = 50)`
  ]
}

function quoted(schema = 'y_quorum') {
  return `"${schema.replaceAll('"', '""')}"`
}

type Row = Record<string, unknown>
type Param = string | number | Uint8Array | null | string[] | number[]

// Now, in milliseconds by the database's clock, which every node shares
const NOW_MS = '(extract(epoch FROM clock_timestamp()) * 1000)::bigint'

/**
 * Storage in Postgres. The caller passes the client and owns it: the adapter
 * creates its tables on first use, unless told not to, and never closes the
 * client, so several servers may share one. Tables of another schema version
 * are refused. The namespace leads every key, so a namespace is deleted in one
 * statement per table, and tables can be partitioned by it.
 */
export function postgres(db: PostgresClient, options: PostgresOptions = {}): Storage {
  const channel = postgresChannel(options.schema)
  const store = postgresStore(db, options)
  // After the write's own transaction, on its own: a failed NOTIFY loses no write
  return signalling(store, options.notify
    ? () => void Promise.resolve(db.query(`NOTIFY "${channel}"`)).catch(() => undefined)
    : undefined)
}

function postgresStore(db: PostgresClient, options: PostgresOptions): Storage {
  const schema = quoted(options.schema)
  const t = (table: string) => `${schema}.${table}`
  // Leases are not deleted with a document: their epochs keep growing
  const tables = [
    'documents', 'checkpoint_parts', 'log', 'records', 'versions', 'history', 'claims', 'people',
    'pruned'
  ]

  let ready: Promise<void> | undefined
  // Created once per adapter; a failure is forgotten so the next call tries again
  const setup = () => {
    ready ??= createTables().catch((error: unknown) => {
      ready = undefined
      throw error
    })
    return ready
  }

  async function createTables() {
    if (options.createTables !== false) {
      // One by one: PGlite's `query` takes one statement at a time
      for (const statement of postgresSchema(options)) {
        await db.query(statement)
      }
    }
    let version: number | undefined
    try {
      const [row] = (await db.query(`SELECT version FROM ${t('schema_version')}`)).rows
      version = row ? num(row.version) : undefined
    } catch {
      version = undefined
    }
    if (version !== POSTGRES_SCHEMA_VERSION) {
      throw new Error(version === undefined
        ? `y-quorum: no tables in ${schema}; run postgresSchema() or leave createTables on`
        : `y-quorum: the tables in ${schema} are at schema version ${version}, ` +
          `this adapter needs ${POSTGRES_SCHEMA_VERSION}`)
    }
  }

  // Whether the document of $1 and $2 is still there: what is written beside
  // it once it is deleted, by a node that has not noticed yet, is not kept
  const there = () =>
    `EXISTS (SELECT 1 FROM ${t('documents')} d WHERE d.namespace = $1 AND d.id = $2)`

  // Fenced as the log is: with an epoch, the lease row is share-locked while
  // the statement writes, and nothing is written once the lease is another's.
  // `held` goes among the statement's WITH queries, `holds()` in its WHERE.
  const held = (param: number) =>
    `held AS (SELECT 1 FROM ${t('leases')} WHERE namespace = $1 AND id = $2 AND epoch = $${param} FOR SHARE)`
  const holds = (param: number) => `($${param}::bigint IS NULL OR EXISTS (SELECT 1 FROM held))`

  // Written nothing for a stale lease: told so, as the log is
  async function fenced(namespace: string, id: string, epoch: number | undefined) {
    if (epoch === undefined) {
      return
    }
    const [row] = await query(
      `SELECT epoch FROM ${t('leases')} WHERE namespace = $1 AND id = $2`,
      [namespace, id]
    )
    if (!row || num(row.epoch) !== epoch) {
      throw new StaleLease(namespace, id)
    }
  }

  async function query(text: string, params: Param[] = []) {
    await setup()
    return (await db.query(text, params)).rows
  }

  function partsOf(checkpoint: Checkpoint): Array<[string, Uint8Array]> {
    const parts: Array<[string, Uint8Array]> = [
      ['content', checkpoint.states.content ?? new Uint8Array()]
    ]
    for (const [layer, state] of Object.entries(checkpoint.states)) {
      if (layer !== 'content' && state) {
        parts.push([layer, state])
      }
    }
    for (const [layer, map] of Object.entries(checkpoint.attributions ?? {})) {
      if (map) {
        parts.push([`attributions:${layer}`, map])
      }
    }
    if (checkpoint.reviewed) {
      parts.push(['reviewed', checkpoint.reviewed])
    }
    return parts
  }

  const logEntry = (row: Row): LogEntry => ({
    seq: num(row.seq),
    at: num(row.at),
    layer: str(row.layer) as Layer,
    actor: json<ActorKeys>(row.actor),
    update: bytes(row.body),
    ...(row.paths !== null && row.paths !== undefined ? { paths: json<Path[]>(row.paths) } : {}),
    ...(row.context !== null && row.context !== undefined
      ? { context: json<WriteContext>(row.context) }
      : {}),
    ...(row.epoch !== null && row.epoch !== undefined ? { epoch: num(row.epoch) } : {})
  })

  const readLog = (namespace: string, id: string, from: number) => query(
    `SELECT seq, at, layer, actor::text AS actor, body, paths::text AS paths,
      context::text AS context, epoch FROM ${t('log')}
      WHERE namespace = $1 AND id = $2 AND seq > $3 ORDER BY seq`,
    [namespace, id, from]
  )

  // A lease, and until when its holder is alive: 0 when nobody holds it or its holder is not
  const leaseRow = async (namespace: string, id: string): Promise<Row | undefined> => {
    const [row] = await query(
      `SELECT l.holder, l.address, l.epoch,
        CASE WHEN l.holder <> '' AND n.instance = l.instance AND n.until > ${NOW_MS}
          THEN n.until ELSE 0 END AS until
      FROM ${t('leases')} l LEFT JOIN ${t('nodes')} n ON n.id = l.holder
      WHERE l.namespace = $1 AND l.id = $2`,
      [namespace, id]
    )
    return row
  }

  return {
    load: async (namespace, id) => {
      // The document and its checkpoint in one statement, so a checkpoint
      // written meanwhile is not read half old, half new
      const parts = await query(
        `SELECT d.type, d.incarnation, d.created_at, d.updated_at, d.checkpoint_seq, p.part, p.state
          FROM ${t('documents')} d
          JOIN ${t('checkpoint_parts')} p ON p.namespace = d.namespace AND p.id = d.id
          WHERE d.namespace = $1 AND d.id = $2`,
        [namespace, id]
      )
      const first = parts[0]
      if (!first) {
        return undefined
      }
      const seq = num(first.checkpoint_seq)
      const checkpoint: Checkpoint = { states: {} }
      for (const row of parts) {
        const part = str(row.part)
        const state = bytes(row.state)
        if (part === 'reviewed') {
          checkpoint.reviewed = state
        } else if (part.startsWith('attributions:')) {
          const layer = part.slice('attributions:'.length) as Layer
          checkpoint.attributions = { ...checkpoint.attributions, [layer]: state }
        } else {
          checkpoint.states[part as Layer] = state
        }
      }
      // The log after the checkpoint read: later checkpoints keep the log whole,
      // so this is right even when one is written meanwhile
      const [entries, records, versions, heads] = await Promise.all([
        readLog(namespace, id, seq),
        query(
          `SELECT seq, kind, at, actor::text AS actor, on_behalf_of::text AS on_behalf_of,
            data::text AS data, record_id, log_seq
            FROM ${t('records')} WHERE namespace = $1 AND id = $2 ORDER BY seq`,
          [namespace, id]
        ),
        query(
          `SELECT info::text AS info FROM ${t('versions')}
            WHERE namespace = $1 AND id = $2 ORDER BY seq, position`,
          [namespace, id]
        ),
        query(
          `SELECT seq, hash, entry->>'to' AS "to" FROM ${t('history')}
            WHERE namespace = $1 AND id = $2 ORDER BY seq DESC LIMIT 1`,
          [namespace, id]
        )
      ])
      const head = heads[0]
      return {
        meta: {
          type: str(first.type),
          incarnation: str(first.incarnation),
          createdAt: num(first.created_at),
          updatedAt: num(first.updated_at)
        },
        versions: versions.map((row) => json<VersionInfo>(row.info)),
        ...(head
          ? { historyHead: { seq: num(head.seq), hash: str(head.hash), to: num(head.to) } }
          : {}),
        checkpoint: { ...checkpoint, seq },
        entries: entries.map(logEntry),
        records: records.map((row): DocumentRecord => ({
          seq: num(row.seq),
          logSeq: num(row.log_seq),
          kind: str(row.kind),
          at: num(row.at),
          actor: json<DocumentRecord['actor']>(row.actor),
          ...(row.on_behalf_of !== null
            ? { onBehalfOf: json<DocumentRecord['actor']>(row.on_behalf_of) }
            : {}),
          data: json<unknown>(row.data),
          ...(row.record_id !== null ? { id: str(row.record_id) } : {})
        }))
      }
    },

    create: async (namespace, id, meta, checkpoint) => {
      // One statement: nothing is inserted for an id that is there or was
      // deleted, nor its parts. The content is always a part, so a row back
      // means created.
      const parts = values(partsOf(checkpoint), ['text', 'bytea'], 6)
      const rows = await query(
        `WITH doc AS (
          INSERT INTO ${t('documents')}
          SELECT $1::text, $2::text, $3::text, $4::text, $5::bigint, 0, $5::bigint
          WHERE NOT EXISTS (SELECT 1 FROM ${t('deleted')} WHERE namespace = $1 AND id = $2)
          ON CONFLICT DO NOTHING
          RETURNING namespace, id
        )
        INSERT INTO ${t('checkpoint_parts')} (namespace, id, part, state)
        SELECT doc.namespace, doc.id, v.part, v.state
        FROM doc, (VALUES ${parts.sql}) AS v(part, state)
        RETURNING 1`,
        [namespace, id, meta.type, meta.incarnation, meta.createdAt, ...parts.params]
      )
      if (rows.length) {
        return 'created'
      }
      const [gone] = await query(
        `SELECT 1 FROM ${t('deleted')} WHERE namespace = $1 AND id = $2`, [namespace, id])
      return gone ? 'deleted' : 'exists'
    },

    append: async (namespace, id, entries, epoch, records = []) => {
      if (!entries.length && !records.length) {
        return
      }
      // $1 and $2 name the document, $3 the epoch; the log's rows, then the records'
      const log = values(
        entries.map((entry) => [
          entry.seq, entry.at, entry.layer, JSON.stringify(entry.actor), entry.update,
          entry.paths ? JSON.stringify(entry.paths) : null,
          entry.context ? JSON.stringify(entry.context) : null, entry.epoch ?? null
        ]),
        ['bigint', 'bigint', 'text', 'jsonb', 'bytea', 'jsonb', 'jsonb', 'bigint'],
        4
      )
      const kept = values(
        records.map((record) => [
          record.seq, record.kind, record.at, JSON.stringify(record.actor),
          record.onBehalfOf ? JSON.stringify(record.onBehalfOf) : null,
          JSON.stringify(record.data ?? null), record.id ?? null, record.logSeq
        ]),
        ['bigint', 'text', 'bigint', 'jsonb', 'jsonb', 'jsonb', 'text', 'bigint'],
        4 + log.params.length
      )
      // The lease row is share-locked while the log is written: a node taking the
      // document over waits for this write, and a write after the takeover sees
      // the new epoch and inserts nothing. The records go in the same statement,
      // so they are kept with the writes or not at all.
      const statements = [`${held(3)}`]
      if (entries.length) {
        statements.push(`logged AS (
          INSERT INTO ${t('log')} (namespace, id, seq, at, layer, actor, body, paths, context, epoch)
          SELECT $1, $2, v.seq, v.at, v.layer, v.actor, v.body, v.paths, v.context, v.epoch
          FROM (VALUES ${log.sql}) AS v(seq, at, layer, actor, body, paths, context, epoch)
          WHERE ${holds(3)}
          RETURNING seq
        )`)
      }
      // When it last changed, on the document, for retention and listing to query
      const touched = 4 + log.params.length + kept.params.length
      if (entries.length) {
        statements.push(`touched AS (
          UPDATE ${t('documents')} SET updated_at = GREATEST(updated_at, $${touched}::bigint)
          WHERE namespace = $1 AND id = $2 AND ${holds(3)}
          RETURNING 1
        )`)
      }
      if (records.length) {
        statements.push(`recorded AS (
          INSERT INTO ${t('records')}
          SELECT $1::text, $2::text, v.seq, v.kind, v.at, v.actor, v.on_behalf_of, v.data, v.record_id,
            v.log_seq
          FROM (VALUES ${kept.sql}) AS v(seq, kind, at, actor, on_behalf_of, data, record_id, log_seq)
          WHERE ${holds(3)}
          RETURNING seq
        )`)
      }
      const [row] = await query(
        `WITH ${statements.join(', ')}
        SELECT ${holds(3)} AS held`,
        [namespace, id, epoch ?? null, ...log.params, ...kept.params,
          ...(entries.length ? [Math.max(...entries.map((entry) => entry.at))] : [])]
      )
      if (!row?.held) {
        throw new StaleLease(namespace, id)
      }
    },

    checkpoint: async (namespace, id, checkpoint, seq, epoch) => {
      // One statement, so a load sees the old checkpoint or the new one. The
      // parts kept are upserted and the others deleted: those touch different
      // rows, which is what makes it safe in one statement.
      const parts = partsOf(checkpoint)
      const rows = values(parts, ['text', 'bytea'], 5)
      // The part names among the parameters, as an array
      const names = `ARRAY[${parts.map((_, index) => `$${5 + index * 2}::text`).join(', ')}]`
      await query(
        `WITH ${held(4)}, doc AS (
          UPDATE ${t('documents')} SET checkpoint_seq = $3
          WHERE namespace = $1 AND id = $2 AND ${holds(4)}
          RETURNING namespace, id
        ), gone AS (
          DELETE FROM ${t('checkpoint_parts')} p USING doc
          WHERE p.namespace = doc.namespace AND p.id = doc.id
            AND p.part <> ALL (${names})
        )
        INSERT INTO ${t('checkpoint_parts')} (namespace, id, part, state)
        SELECT doc.namespace, doc.id, v.part, v.state
        FROM doc, (VALUES ${rows.sql}) AS v(part, state)
        ON CONFLICT (namespace, id, part) DO UPDATE SET state = excluded.state`,
        [namespace, id, seq, epoch ?? null, ...rows.params]
      )
      await fenced(namespace, id, epoch)
    },

    appendRecord: async (namespace, id, record, epoch) => {
      await query(
        `WITH ${held(10)} INSERT INTO ${t('records')}
          SELECT $1::text, $2::text, $3::bigint, $4::text, $5::bigint, $6::jsonb, $7::jsonb,
            $8::jsonb, $9::text, $11::bigint
          WHERE ${there()} AND ${holds(10)}`,
        [
          namespace, id, record.seq, record.kind, record.at, JSON.stringify(record.actor),
          record.onBehalfOf ? JSON.stringify(record.onBehalfOf) : null,
          JSON.stringify(record.data ?? null), record.id ?? null, epoch ?? null, record.logSeq
        ]
      )
      await fenced(namespace, id, epoch)
    },

    log: async (namespace, id, from = 0) => (await readLog(namespace, id, from)).map(logEntry),

    position: async (consumer) => {
      const [row] = await query(`SELECT position FROM ${t('consumers')} WHERE consumer = $1`, [consumer])
      return row && row.position !== null ? str(row.position) : undefined
    },

    keepPosition: async (consumer, at, holder) => {
      if (holder === undefined) {
        await query(
          `INSERT INTO ${t('consumers')} (consumer, position, updated_at) VALUES ($1, $2, ${NOW_MS})
            ON CONFLICT (consumer) DO UPDATE SET position = excluded.position, updated_at = excluded.updated_at`,
          [consumer, at]
        )
        return true
      }
      const kept = await query(
        `UPDATE ${t('consumers')} SET position = $2, updated_at = ${NOW_MS}
          WHERE consumer = $1 AND holder = $3 AND until > ${NOW_MS} RETURNING 1`,
        [consumer, at, holder]
      )
      return kept.length > 0
    },

    holdConsumer: async (consumer, holder, ttl) => (await query(
      `INSERT INTO ${t('consumers')} AS c (consumer, updated_at, holder, until)
        VALUES ($1, ${NOW_MS}, $2, ${NOW_MS} + $3::bigint)
        ON CONFLICT (consumer) DO UPDATE SET holder = excluded.holder, until = excluded.until
        WHERE c.holder = excluded.holder OR c.holder IS NULL OR c.until <= ${NOW_MS}
        RETURNING 1`,
      [consumer, holder, ttl]
    )).length > 0,

    releaseConsumer: async (consumer, holder) => {
      await query(
        `UPDATE ${t('consumers')} SET holder = NULL, until = 0 WHERE consumer = $1 AND holder = $2`,
        [consumer, holder]
      )
    },

    appendHistory: async (namespace, id, entries, epoch) => {
      if (!entries.length) {
        return
      }
      const rows = values(
        entries.map((entry) => {
          const { payload, ...rest } = entry
          return [entry.seq, JSON.stringify(rest), payload ?? null, entry.hash]
        }),
        ['bigint', 'jsonb', 'bytea', 'text'],
        4
      )
      await query(
        `WITH ${held(3)} INSERT INTO ${t('history')} (namespace, id, seq, entry, payload, hash)
          SELECT $1, $2, v.seq, v.entry, v.payload, v.hash
          FROM (VALUES ${rows.sql}) AS v(seq, entry, payload, hash)
          WHERE ${there()} AND ${holds(3)}`,
        [namespace, id, epoch ?? null, ...rows.params]
      )
      await fenced(namespace, id, epoch)
    },

    prune: async (namespace, id, { before, upTo }) => {
      // With a mark in the stream, in the same statement: a reader that had not
      // read what went reads the document whole
      await query(
        `WITH gone AS (
          DELETE FROM ${t('log')} WHERE namespace = $1 AND id = $2 AND at < $3 AND seq <= $4 RETURNING seq
        )
        INSERT INTO ${t('pruned')} (namespace, id, up_to, at, incarnation)
        SELECT d.namespace, d.id, (SELECT max(seq) FROM gone), $5, d.incarnation
        FROM ${t('documents')} d
        WHERE d.namespace = $1 AND d.id = $2 AND EXISTS (SELECT 1 FROM gone)`,
        [namespace, id, before, upTo, Date.now()]
      )
      // A signature is what proves the rest: it is never let go
      await query(
        `UPDATE ${t('history')} SET payload = NULL WHERE namespace = $1 AND id = $2
          AND (entry->>'until')::bigint < $3 AND entry->>'kind' <> 'signature'`,
        [namespace, id, before]
      )
    },

    changes: async (after, limit, options) => {
      // The cursor is the transaction, then within it the kind of row and its
      // position: the statements of one transaction take positions in no set
      // order, so a write's entry and its records read in the order they mean
      const [tx, rank, at] = after ? after.split('.') : [null, null, null]
      const joined = `JOIN ${t('documents')} d ON d.namespace = x.namespace AND d.id = x.id`
      // One statement: one snapshot of all of it. Only transactions older than
      // the oldest still open: one committing later never lands behind the cursor.
      const rows = await query(
        `SELECT kind, rank, namespace, id, incarnation, tx::text AS tx, position, body::text AS body FROM (
          SELECT 'created' AS kind, 0 AS rank, x.namespace, x.id, x.incarnation, x.tx, x.position,
            jsonb_build_object('type', x.type, 'at', x.created_at) AS body
            FROM ${t('documents')} x
          UNION ALL SELECT 'log', 1, x.namespace, x.id, d.incarnation, x.tx, x.position,
            jsonb_build_object('seq', x.seq, 'at', x.at, 'layer', x.layer, 'actor', x.actor, 'paths', x.paths)
            FROM ${t('log')} x ${joined}
          UNION ALL SELECT 'record', 2, x.namespace, x.id, d.incarnation, x.tx, x.position,
            jsonb_build_object('seq', x.seq, 'logSeq', x.log_seq, 'kind', x.kind, 'at', x.at, 'actor', x.actor,
              'onBehalfOf', x.on_behalf_of, 'data', x.data, 'id', x.record_id)
            FROM ${t('records')} x ${joined}
          UNION ALL SELECT 'version', 3, x.namespace, x.id, d.incarnation, x.tx, x.position, x.info
            FROM ${t('versions')} x ${joined}
          UNION ALL SELECT 'pruned', 4, x.namespace, x.id, x.incarnation, x.tx, x.position,
            jsonb_build_object('upTo', x.up_to, 'at', x.at)
            FROM ${t('pruned')} x
          UNION ALL SELECT 'deleted', 5, x.namespace, x.id, x.incarnation, x.tx, x.position,
            jsonb_build_object('at', x.at, 'by', x.by_, 'headSeq', x.head_seq, 'headHash', x.head_hash)
            FROM ${t('deleted')} x
          UNION ALL SELECT 'history', 6, x.namespace, x.id, d.incarnation, x.tx, x.position, x.entry
            FROM ${t('history')} x ${joined}
        ) AS rows
        WHERE rows.tx < pg_snapshot_xmin(pg_current_snapshot())
          AND ($1::xid8 IS NULL OR (rows.tx, rows.rank, rows.position) > ($1::xid8, $2::int, $3::bigint))
          AND ($5::text IS NULL OR rows.namespace = $5::text)
        ORDER BY rows.tx, rows.rank, rows.position
        LIMIT $4`,
        [
          tx, rank === null ? null : Number(rank), at === null ? null : Number(at), limit,
          options?.namespace ?? null
        ]
      )
      const changes: Change[] = rows.map((row) => {
        const where = { namespace: str(row.namespace), document: str(row.id), incarnation: str(row.incarnation) }
        const body = json<Record<string, unknown>>(row.body)
        const change: ChangeOf = (() => {
          switch (str(row.kind)) {
            case 'created': return { ...where, kind: 'created', type: String(body.type), at: Number(body.at) }
            case 'log': return {
              ...where, kind: 'log',
              entry: {
                seq: Number(body.seq), at: Number(body.at), layer: body.layer as Layer,
                actor: body.actor as ActorKeys, ...(body.paths !== null ? { paths: body.paths as Path[] } : {})
              }
            }
            case 'record': return {
              ...where, kind: 'record',
              record: {
                seq: Number(body.seq), logSeq: Number(body.logSeq), kind: String(body.kind), at: Number(body.at),
                actor: body.actor as string, ...(body.onBehalfOf !== null ? { onBehalfOf: body.onBehalfOf as string } : {}),
                data: body.data, ...(body.id !== null ? { id: String(body.id) } : {})
              }
            }
            case 'version': return { ...where, kind: 'version', version: body as unknown as VersionInfo }
            case 'pruned': return { ...where, kind: 'pruned', upTo: Number(body.upTo), at: Number(body.at) }
            case 'history': return { ...where, kind: 'history', entry: body as unknown as Omit<HistoryEntry, 'payload'> }
            default: return {
              ...where, kind: 'deleted', at: Number(body.at), ...(body.by !== null ? { by: String(body.by) } : {}),
              ...(body.headSeq !== null && body.headSeq !== undefined
                ? { head: { seq: Number(body.headSeq), hash: String(body.headHash) } }
                : {})
            }
          }
        })()
        return { ...change, id: changeId(change) }
      })
      const last = rows.at(-1)
      return { changes, next: last ? `${str(last.tx)}.${num(last.rank)}.${num(last.position)}` : after ?? '' }
    },

    history: async (namespace, id, from = 0, limit) => {
      const rows = await query(
        `SELECT entry::text AS entry, payload FROM ${t('history')}
          WHERE namespace = $1 AND id = $2 AND seq > $3 ORDER BY seq LIMIT $4`,
        [namespace, id, from, limit ?? null]
      )
      return rows.map((row): HistoryEntry => ({
        ...json<Omit<HistoryEntry, 'payload'>>(row.entry),
        ...(row.payload !== null ? { payload: bytes(row.payload) } : {})
      }))
    },

    addVersion: async (namespace, id, version, state, epoch) => {
      await query(
        `WITH ${held(7)} INSERT INTO ${t('versions')} (namespace, id, version_id, seq, info, state)
          SELECT $1::text, $2::text, $3::text, $4::bigint, $5::jsonb, $6::bytea
          WHERE ${there()} AND ${holds(7)}`,
        [namespace, id, version.id, version.seq, JSON.stringify(version), state, epoch ?? null]
      )
      await fenced(namespace, id, epoch)
    },

    versionState: async (namespace, id, versionId) => {
      const [row] = await query(
        `SELECT state FROM ${t('versions')} WHERE namespace = $1 AND id = $2 AND version_id = $3`,
        [namespace, id, versionId]
      )
      return row ? bytes(row.state) : undefined
    },

    claimClient: async (namespace, id, client, principal) => {
      await query(
        `INSERT INTO ${t('claims')}
          SELECT $1::text, $2::text, $3::bigint, $4::text WHERE ${there()}
          ON CONFLICT DO NOTHING`,
        [namespace, id, client, principal]
      )
      const [row] = await query(
        `SELECT principal FROM ${t('claims')} WHERE namespace = $1 AND id = $2 AND client = $3`,
        [namespace, id, client]
      )
      return row?.principal === principal
    },

    addPeople: async (namespace, id, people) => {
      for (const [key, person] of Object.entries(people)) {
        await query(
          `INSERT INTO ${t('people')}
            SELECT $1::text, $2::text, $3::text, $4::jsonb WHERE ${there()}
            ON CONFLICT (namespace, id, key) DO UPDATE SET person = EXCLUDED.person`,
          [namespace, id, key, JSON.stringify(person)]
        )
      }
    },

    people: async (namespace, id) => {
      const rows = await query(`SELECT key, person::text AS person FROM ${t('people')} WHERE namespace = $1 AND id = $2`, [namespace, id])
      return Object.fromEntries(rows.map((row) => [String(row.key), json<Person>(row.person)]))
    },

    erasePerson: async (key) => {
      await query(`DELETE FROM ${t('people')} WHERE key = $1`, [key])
    },

    clientHolder: async (namespace, id, client) => {
      const [row] = await query(
        `SELECT principal FROM ${t('claims')} WHERE namespace = $1 AND id = $2 AND client = $3`,
        [namespace, id, client]
      )
      return row ? str(row.principal) : undefined
    },

    fencing: true,
    lease: async (namespace, id, node, ttl) => {
      // The node's heartbeat renewed, and the lease taken when nobody holds it,
      // it was let go, or its holder is not alive: with the next epoch. Kept,
      // epoch and all, by its holder; taken from it, with the next, by the same
      // node restarted (another instance). One statement, by the database's clock.
      const [taken] = await query(
        `WITH now_ AS (SELECT ${NOW_MS} AS ms),
        beat AS (
          INSERT INTO ${t('nodes')} (id, instance, until) SELECT $3, $6, ms + $5::bigint FROM now_
          ON CONFLICT (id) DO UPDATE SET instance = excluded.instance, until = excluded.until
        ), taken AS (
          INSERT INTO ${t('leases')} AS l (namespace, id, holder, instance, address, epoch)
          VALUES ($1, $2, $3, $6, $4, 1)
          ON CONFLICT (namespace, id) DO UPDATE SET
            epoch = CASE WHEN l.holder = excluded.holder AND l.instance = excluded.instance
              THEN l.epoch ELSE l.epoch + 1 END,
            holder = excluded.holder, instance = excluded.instance, address = excluded.address
          WHERE l.holder = excluded.holder OR l.holder = '' OR NOT EXISTS (
            SELECT 1 FROM ${t('nodes')} n, now_
            WHERE n.id = l.holder AND n.instance = l.instance AND n.until > now_.ms)
          RETURNING holder, address, epoch
        )
        SELECT holder, address, epoch, (SELECT ms FROM now_) + $5::bigint AS until FROM taken`,
        [namespace, id, node.id, node.address, ttl, node.instance]
      )
      const held = taken ?? await leaseRow(namespace, id)
      if (!held) {
        throw new Error(`y-quorum: no lease on ${namespace}/${id}`)
      }
      return leaseOf(held)
    },

    heartbeat: async (node, ttl, held) => {
      // One write, the node's own row, and a read of what it holds
      const lost = await query(
        `WITH beat AS (
          INSERT INTO ${t('nodes')} (id, instance, until) VALUES ($1, $2, ${NOW_MS} + $3::bigint)
          ON CONFLICT (id) DO UPDATE SET instance = excluded.instance, until = excluded.until
        )
        SELECT h.namespace, h.id
        FROM unnest($4::text[], $5::text[], $6::bigint[]) AS h(namespace, id, epoch)
        LEFT JOIN ${t('leases')} l ON l.namespace = h.namespace AND l.id = h.id
        WHERE l.id IS NULL OR l.holder <> $1 OR l.instance <> $2 OR l.epoch <> h.epoch`,
        [
          node.id, node.instance, ttl,
          held.map((lease) => lease.namespace), held.map((lease) => lease.id),
          held.map((lease) => lease.epoch)
        ]
      )
      return lost.map((row) => ({ namespace: str(row.namespace), id: str(row.id) }))
    },

    leaseOf: async (namespace, id) => {
      const held = await leaseRow(namespace, id)
      return held && leaseOf(held)
    },

    holdersIn: async (namespace) => (await query(
      `SELECT DISTINCT l.holder, l.address FROM ${t('leases')} l
      JOIN ${t('nodes')} n ON n.id = l.holder AND n.instance = l.instance AND n.until > ${NOW_MS}
      WHERE l.namespace = $1 AND l.holder <> ''`,
      [namespace]
    )).map((row) => ({ holder: str(row.holder), address: str(row.address) })),

    releaseLease: async (namespace, id, node) => {
      // Let go rather than removed: the epoch must keep growing, or a node that
      // held an old lease could match a new one
      await query(
        `UPDATE ${t('leases')} SET holder = '', instance = ''
          WHERE namespace = $1 AND id = $2 AND holder = $3`,
        [namespace, id, node]
      )
    },

    delete: async (namespace, id, by) => {
      // The lease ended first, with the next epoch: a node still holding the
      // document writes nothing more to it
      // document writes nothing more to it. One statement, so nobody takes
      // the lease and writes between the two.
      const where = id !== undefined ? 'namespace = $1 AND id = $2' : 'namespace = $1'
      const documentWhere = id !== undefined ? 'd.namespace = $1 AND d.id = $2' : 'd.namespace = $1'
      const params: Param[] = id !== undefined ? [namespace, id] : [namespace]
      const at = params.length + 1
      const deletes = tables.map((table, index) =>
        `d${index} AS (DELETE FROM ${t(table)} WHERE ${where})`)
      // Kept that each was deleted, so its id is not used again
      await query(
        `WITH fence AS (
          UPDATE ${t('leases')} SET holder = '', instance = '', address = '', epoch = epoch + 1
          WHERE ${where}
        ), kept AS (
          INSERT INTO ${t('deleted')} (namespace, id, at, by_, incarnation, head_seq, head_hash)
          SELECT d.namespace, d.id, $${at}::bigint, $${at + 1}::text, d.incarnation, h.seq, h.hash
          FROM ${t('documents')} d
          LEFT JOIN LATERAL (
            SELECT seq, hash FROM ${t('history')} x
            WHERE x.namespace = d.namespace AND x.id = d.id ORDER BY seq DESC LIMIT 1
          ) h ON true
          WHERE ${documentWhere}
          ON CONFLICT DO NOTHING
        ), ${deletes.join(', ')}
        SELECT 1`,
        [...params, Date.now(), by ?? null]
      )
    }
  }
}

/** `VALUES` rows with numbered, typed parameters, from `$first` on */
function values(rows: Param[][], types: string[], first: number) {
  const params: Param[] = []
  const sql = rows.map((row) => `(${row.map((value, index) => {
    params.push(value)
    return `$${first + params.length - 1}::${types[index]}`
  }).join(', ')})`).join(', ')
  return { sql, params }
}

// Drivers differ: node-postgres gives bigints as strings and bytea as Buffers,
// PGlite numbers and Uint8Arrays. JSON is read as text, so a JSON string is
// never mistaken for JSON to parse.

function num(value: unknown): number {
  return Number(value)
}

function str(value: unknown): string {
  return String(value)
}

function bytes(value: unknown): Uint8Array {
  if (!(value instanceof Uint8Array)) {
    throw new Error('y-quorum: expected bytea')
  }
  return new Uint8Array(value)
}

function json<T>(value: unknown): T {
  return JSON.parse(str(value)) as T
}

function leaseOf(row: Row): Lease {
  return {
    holder: str(row.holder),
    address: str(row.address),
    epoch: num(row.epoch),
    until: num(row.until)
  }
}
