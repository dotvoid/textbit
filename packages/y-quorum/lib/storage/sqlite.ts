import { DatabaseSync } from 'node:sqlite'
import type { DocumentRecord, Layer, Person, VersionInfo } from '@dotvoid/y-quorum-client/protocol'
import {
  StaleLease, changeId, type Change, type ChangeOf, type Checkpoint, type CreatedAs, type Lease, type LogEntry,
  type Storage, type WriteContext
} from '../types'
import type { Path } from '@dotvoid/y-quorum-client/model'
import { signalling } from './signal'
import type { ActorKeys, HistoryEntry } from '../history'

/**
 * Storage in one SQLite file, through Node's built-in `node:sqlite`: the
 * default for a server in one process, no other software needed.
 */
// Where a row of the stream is
function where(row: Record<string, string | number | null>) {
  return { namespace: String(row.namespace), document: String(row.id), incarnation: String(row.incarnation) }
}

type LogRow = {
  seq: number, at: number, layer: string, actor: string, update_: Uint8Array, paths: string | null,
  context: string | null, epoch: number | null
}

function logEntry(entry: LogRow): LogEntry {
  return {
    seq: entry.seq,
    at: entry.at,
    layer: entry.layer as Layer,
    actor: JSON.parse(entry.actor) as ActorKeys,
    update: new Uint8Array(entry.update_),
    ...(entry.paths !== null ? { paths: JSON.parse(entry.paths) as Path[] } : {}),
    ...(entry.context !== null ? { context: JSON.parse(entry.context) as WriteContext } : {}),
    ...(entry.epoch !== null ? { epoch: entry.epoch } : {})
  }
}

/**
 * Storage in a SQLite file, with node:sqlite. Keeps the stream, so `changes` reads across
 * documents, and leases, for nodes on one machine sharing the file. `:memory:` keeps nothing
 * after the process.
 */
export function sqlite(file: string): Storage {
  return signalling(sqliteStore(file))
}

function sqliteStore(file: string): Storage {
  const db = new DatabaseSync(file)
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS documents (
      namespace TEXT NOT NULL, id TEXT NOT NULL,
      type TEXT NOT NULL, incarnation TEXT NOT NULL, created_at INTEGER NOT NULL,
      checkpoint BLOB NOT NULL, checkpoint_seq INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      position INTEGER NOT NULL,
      PRIMARY KEY (namespace, id)
    );
    CREATE TABLE IF NOT EXISTS layer_checkpoints (
      namespace TEXT NOT NULL, id TEXT NOT NULL, layer TEXT NOT NULL, state BLOB NOT NULL,
      PRIMARY KEY (namespace, id, layer)
    );
    CREATE TABLE IF NOT EXISTS log (
      namespace TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL,
      at INTEGER NOT NULL, layer TEXT NOT NULL, actor TEXT NOT NULL, update_ BLOB NOT NULL,
      paths TEXT, position INTEGER NOT NULL, context TEXT, epoch INTEGER,
      PRIMARY KEY (namespace, id, seq)
    );
    CREATE TABLE IF NOT EXISTS records (
      namespace TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL,
      kind TEXT NOT NULL, at INTEGER NOT NULL, actor TEXT NOT NULL, on_behalf_of TEXT, data TEXT NOT NULL,
      record_id TEXT, log_seq INTEGER NOT NULL, position INTEGER NOT NULL,
      PRIMARY KEY (namespace, id, seq)
    );
    CREATE TABLE IF NOT EXISTS versions (
      namespace TEXT NOT NULL, id TEXT NOT NULL, version_id TEXT NOT NULL, seq INTEGER NOT NULL,
      info TEXT NOT NULL, state BLOB NOT NULL, position INTEGER NOT NULL,
      PRIMARY KEY (namespace, id, version_id)
    );
    CREATE TABLE IF NOT EXISTS history (
      namespace TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL,
      entry TEXT NOT NULL, payload BLOB, hash TEXT NOT NULL, position INTEGER NOT NULL,
      PRIMARY KEY (namespace, id, seq)
    );
    CREATE TABLE IF NOT EXISTS consumers (
      consumer TEXT PRIMARY KEY, position TEXT, updated_at INTEGER NOT NULL,
      holder TEXT, until INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS people (
      namespace TEXT NOT NULL, id TEXT NOT NULL, key TEXT NOT NULL, person TEXT NOT NULL,
      PRIMARY KEY (namespace, id, key)
    );
    CREATE TABLE IF NOT EXISTS leases (
      namespace TEXT NOT NULL, id TEXT NOT NULL,
      holder TEXT NOT NULL, instance TEXT NOT NULL, address TEXT NOT NULL, epoch INTEGER NOT NULL,
      PRIMARY KEY (namespace, id)
    );
    CREATE TABLE IF NOT EXISTS nodes (
      id TEXT PRIMARY KEY, instance TEXT NOT NULL, until INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS deleted (
      namespace TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, by_ TEXT,
      incarnation TEXT NOT NULL, position INTEGER NOT NULL, head_seq INTEGER, head_hash TEXT,
      PRIMARY KEY (namespace, id)
    );
    -- The stream's last position, across documents: one writer at a time, so
    -- positions are taken in the order transactions commit
    CREATE TABLE IF NOT EXISTS positions (n INTEGER NOT NULL);
    INSERT INTO positions SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM positions);
    -- That the log was pruned up to a position, so a reader behind it knows
    CREATE TABLE IF NOT EXISTS pruned (
      namespace TEXT NOT NULL, id TEXT NOT NULL, up_to INTEGER NOT NULL, at INTEGER NOT NULL,
      incarnation TEXT NOT NULL, position INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS documents_position ON documents (position);
    CREATE INDEX IF NOT EXISTS log_position ON log (position);
    CREATE INDEX IF NOT EXISTS records_position ON records (position);
    CREATE INDEX IF NOT EXISTS versions_position ON versions (position);
    CREATE INDEX IF NOT EXISTS pruned_position ON pruned (position);
    CREATE INDEX IF NOT EXISTS deleted_position ON deleted (position);
    CREATE INDEX IF NOT EXISTS history_position ON history (position);
    CREATE INDEX IF NOT EXISTS documents_namespace ON documents (namespace, position);
    CREATE INDEX IF NOT EXISTS log_namespace ON log (namespace, position);
    CREATE INDEX IF NOT EXISTS records_namespace ON records (namespace, position);
    CREATE INDEX IF NOT EXISTS versions_namespace ON versions (namespace, position);
    CREATE INDEX IF NOT EXISTS history_namespace ON history (namespace, position);
    CREATE TABLE IF NOT EXISTS claims (
      namespace TEXT NOT NULL, id TEXT NOT NULL, client INTEGER NOT NULL, principal TEXT NOT NULL,
      PRIMARY KEY (namespace, id, client)
    );
  `)
  const loadDocument = db.prepare('SELECT type, incarnation, created_at, updated_at, checkpoint, checkpoint_seq FROM documents WHERE namespace = ? AND id = ?')
  const loadLog = db.prepare('SELECT seq, at, layer, actor, update_, paths, context, epoch FROM log WHERE namespace = ? AND id = ? AND seq > ? ORDER BY seq')
  const loadRecords = db.prepare(
    'SELECT seq, kind, at, actor, on_behalf_of, data, record_id, log_seq FROM records WHERE namespace = ? AND id = ? ORDER BY seq'
  )
  const insertDocument = db.prepare('INSERT INTO documents VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)')
  // The next position in the stream; taken inside the transaction that writes the row
  const takePosition = db.prepare('UPDATE positions SET n = n + 1 RETURNING n')
  const position = () => (takePosition.get() as { n: number }).n
  const findDeleted = db.prepare('SELECT 1 FROM deleted WHERE namespace = ? AND id = ?')
  const touchDocument = db.prepare('UPDATE documents SET updated_at = max(updated_at, ?) WHERE namespace = ? AND id = ?')
  // The content's state is in documents; the rest of a checkpoint beside it,
  // by key: another layer's state, `attributions:<layer>`, or `reviewed`
  const loadLayers = db.prepare('SELECT layer, state FROM layer_checkpoints WHERE namespace = ? AND id = ?')
  const putLayer = db.prepare('INSERT OR REPLACE INTO layer_checkpoints VALUES (?, ?, ?, ?)')
  const insertEntry = db.prepare('INSERT INTO log VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
  const updateCheckpoint = db.prepare('UPDATE documents SET checkpoint = ?, checkpoint_seq = ? WHERE namespace = ? AND id = ?')
  const insertRecord = db.prepare('INSERT INTO records VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
  const insertHistory = db.prepare('INSERT INTO history VALUES (?, ?, ?, ?, ?, ?, ?)')
  const loadHistory = db.prepare(
    'SELECT entry, payload FROM history WHERE namespace = ? AND id = ? AND seq > ? ORDER BY seq LIMIT ?'
  )
  const loadHistoryHead = db.prepare('SELECT seq, hash, entry FROM history WHERE namespace = ? AND id = ? ORDER BY seq DESC LIMIT 1')
  const insertVersion = db.prepare('INSERT INTO versions VALUES (?, ?, ?, ?, ?, ?, ?)')
  const loadVersions = db.prepare('SELECT info FROM versions WHERE namespace = ? AND id = ? ORDER BY seq, rowid')
  const loadVersionState = db.prepare('SELECT state FROM versions WHERE namespace = ? AND id = ? AND version_id = ?')
  const findClaim = db.prepare('SELECT principal FROM claims WHERE namespace = ? AND id = ? AND client = ?')
  // A lease is held while its holder, as the instance that took it, is alive in `nodes`
  const findLease = db.prepare(`
    SELECT l.holder, l.instance, l.address, l.epoch,
      CASE WHEN n.instance = l.instance AND n.until > ? THEN n.until ELSE 0 END AS until
    FROM leases l LEFT JOIN nodes n ON n.id = l.holder
    WHERE l.namespace = ? AND l.id = ?`)
  const putLease = db.prepare('INSERT OR REPLACE INTO leases VALUES (?, ?, ?, ?, ?, ?)')
  const beat = db.prepare('INSERT OR REPLACE INTO nodes VALUES (?, ?, ?)')
  type LeaseRow = Lease & { instance: string }
  const leaseRow = (namespace: string, id: string) =>
    findLease.get(Date.now(), namespace, id) as LeaseRow | undefined
  const shown = ({ holder, address, epoch, until }: LeaseRow): Lease =>
    ({ holder, address, epoch, until: holder ? until : 0 })
  const insertClaim = db.prepare('INSERT INTO claims VALUES (?, ?, ?, ?)')

  function transaction(work: () => void) {
    db.exec('BEGIN IMMEDIATE') // the write lock at once: two processes never both take a lease
    try {
      work()
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  // Writes beside a document only while it is there: what a node that has not
  // noticed it was deleted writes is not kept
  // Fenced: a node whose lease passed to another writes nothing
  function fence(namespace: string, id: string, epoch: number | undefined) {
    if (epoch !== undefined && leaseRow(namespace, id)?.epoch !== epoch) {
      throw new StaleLease(namespace, id)
    }
  }

  function putRecord(namespace: string, id: string, record: DocumentRecord) {
    insertRecord.run(
      namespace, id, record.seq, record.kind, record.at, JSON.stringify(record.actor),
      record.onBehalfOf ? JSON.stringify(record.onBehalfOf) : null,
      JSON.stringify(record.data ?? null), record.id ?? null, record.logSeq, position()
    )
  }

  function whileThere(namespace: string, id: string, epoch: number | undefined, work: () => void) {
    transaction(() => {
      fence(namespace, id, epoch)
      if (loadDocument.get(namespace, id)) {
        work()
      }
    })
  }

  function putParts(namespace: string, id: string, checkpoint: Checkpoint) {
    for (const [layer, state] of Object.entries(checkpoint.states)) {
      if (layer !== 'content' && state) {
        putLayer.run(namespace, id, layer, state)
      }
    }
    for (const [layer, map] of Object.entries(checkpoint.attributions ?? {})) {
      if (map) {
        putLayer.run(namespace, id, `attributions:${layer}`, map)
      }
    }
    if (checkpoint.reviewed) {
      putLayer.run(namespace, id, 'reviewed', checkpoint.reviewed)
    }
  }

  return {
    load: async (namespace, id) => {
      const row = loadDocument.get(namespace, id) as {
        type: string, incarnation: string, created_at: number, updated_at: number, checkpoint: Uint8Array, checkpoint_seq: number
      } | undefined
      if (!row) {
        return undefined
      }
      const entries = (loadLog.all(namespace, id, row.checkpoint_seq) as LogRow[]).map(logEntry)
      const checkpoint: Checkpoint = { states: { content: new Uint8Array(row.checkpoint) } }
      for (const part of loadLayers.all(namespace, id) as Array<{ layer: string, state: Uint8Array }>) {
        const bytes = new Uint8Array(part.state)
        if (part.layer === 'reviewed') {
          checkpoint.reviewed = bytes
        } else if (part.layer.startsWith('attributions:')) {
          checkpoint.attributions = { ...checkpoint.attributions, [part.layer.slice('attributions:'.length)]: bytes }
        } else {
          checkpoint.states[part.layer as Layer] = bytes
        }
      }
      const records = (loadRecords.all(namespace, id) as Array<{
        seq: number, kind: string, at: number, actor: string, on_behalf_of: string | null, data: string,
        record_id: string | null, log_seq: number
      }>).map((record): DocumentRecord => ({
        seq: record.seq,
        logSeq: record.log_seq,
        kind: record.kind,
        at: record.at,
        actor: JSON.parse(record.actor) as DocumentRecord['actor'],
        ...(record.on_behalf_of ? { onBehalfOf: JSON.parse(record.on_behalf_of) as DocumentRecord['actor'] } : {}),
        data: JSON.parse(record.data) as unknown,
        ...(record.record_id !== null ? { id: record.record_id } : {})
      }))
      const versions = (loadVersions.all(namespace, id) as Array<{ info: string }>)
        .map((version) => JSON.parse(version.info) as VersionInfo)
      const head = loadHistoryHead.get(namespace, id) as { seq: number, hash: string, entry: string } | undefined
      return {
        meta: { type: row.type, incarnation: row.incarnation, createdAt: row.created_at, updatedAt: row.updated_at },
        versions,
        ...(head ? { historyHead: { seq: head.seq, hash: head.hash, to: (JSON.parse(head.entry) as { to: number }).to } } : {}),
        checkpoint: { ...checkpoint, seq: row.checkpoint_seq },
        entries,
        records
      }
    },
    create: async (namespace, id, meta, checkpoint) => {
      let created: CreatedAs = 'created'
      transaction(() => {
        if (loadDocument.get(namespace, id)) {
          created = 'exists'
          return
        }
        if (findDeleted.get(namespace, id)) {
          created = 'deleted'
          return
        }
        insertDocument.run(namespace, id, meta.type, meta.incarnation, meta.createdAt, checkpoint.states.content ?? new Uint8Array(), meta.createdAt, position())
        putParts(namespace, id, checkpoint)
      })
      return created
    },
    append: async (namespace, id, entries, epoch, records = []) => {
      transaction(() => {
        fence(namespace, id, epoch)
        for (const entry of entries) {
          insertEntry.run(
            namespace, id, entry.seq, entry.at, entry.layer, JSON.stringify(entry.actor), entry.update,
            entry.paths ? JSON.stringify(entry.paths) : null, position(),
            entry.context ? JSON.stringify(entry.context) : null, entry.epoch ?? null
          )
          touchDocument.run(entry.at, namespace, id)
        }
        for (const record of records) {
          putRecord(namespace, id, record)
        }
      })
    },
    checkpoint: async (namespace, id, checkpoint, seq, epoch) => {
      whileThere(namespace, id, epoch, () => {
        updateCheckpoint.run(checkpoint.states.content ?? new Uint8Array(), seq, namespace, id)
        putParts(namespace, id, checkpoint)
      })
    },
    position: async (consumer) => (db.prepare('SELECT position FROM consumers WHERE consumer = ?')
      .get(consumer) as { position: string | null } | undefined)?.position ?? undefined,
    keepPosition: async (consumer, at, holder) => {
      const now = Date.now()
      if (holder === undefined) {
        db.prepare(`INSERT INTO consumers (consumer, position, updated_at) VALUES (?, ?, ?)
          ON CONFLICT (consumer) DO UPDATE SET position = excluded.position, updated_at = excluded.updated_at`)
          .run(consumer, at, now)
        return true
      }
      return db.prepare(`UPDATE consumers SET position = ?, updated_at = ?
        WHERE consumer = ? AND holder = ? AND until > ?`).run(at, now, consumer, holder, now).changes > 0
    },
    holdConsumer: async (consumer, holder, ttl) => {
      const now = Date.now()
      return db.prepare(`INSERT INTO consumers (consumer, updated_at, holder, until) VALUES (?, ?, ?, ?)
        ON CONFLICT (consumer) DO UPDATE SET holder = excluded.holder, until = excluded.until
        WHERE consumers.holder = excluded.holder OR consumers.holder IS NULL OR consumers.until <= ?`)
        .run(consumer, now, holder, now + ttl, now).changes > 0
    },
    releaseConsumer: async (consumer, holder) => {
      db.prepare('UPDATE consumers SET holder = NULL, until = 0 WHERE consumer = ? AND holder = ?')
        .run(consumer, holder)
    },
    log: async (namespace, id, from = 0) => (loadLog.all(namespace, id, from) as LogRow[]).map(logEntry),
    appendHistory: async (namespace, id, entries, epoch) => {
      whileThere(namespace, id, epoch, () => {
        for (const entry of entries) {
          const { payload, ...rest } = entry
          insertHistory.run(namespace, id, entry.seq, JSON.stringify(rest), payload ?? null, entry.hash, position())
        }
      })
    },
    history: async (namespace, id, from = 0, limit) =>
      (loadHistory.all(namespace, id, from, limit ?? -1) as Array<{ entry: string, payload: Uint8Array | null }>).map((row): HistoryEntry => ({
        ...(JSON.parse(row.entry) as Omit<HistoryEntry, 'payload'>),
        ...(row.payload ? { payload: new Uint8Array(row.payload) } : {})
      })),
    addVersion: async (namespace, id, version, state, epoch) => {
      whileThere(namespace, id, epoch, () => {
        insertVersion.run(namespace, id, version.id, version.seq, JSON.stringify(version), state, position())
      })
    },
    versionState: async (namespace, id, versionId) => {
      const row = loadVersionState.get(namespace, id, versionId) as { state: Uint8Array } | undefined
      return row ? new Uint8Array(row.state) : undefined
    },
    appendRecord: async (namespace, id, record, epoch) => {
      whileThere(namespace, id, epoch, () => putRecord(namespace, id, record))
    },
    fencing: true,
    lease: async (namespace, id, node, ttl) => {
      let lease: Lease | undefined
      transaction(() => {
        const current = leaseRow(namespace, id)
        const mine = current?.holder === node.id && current.instance === node.instance
        // A node restarted under the same id takes its own at once
        const restarted = current?.holder === node.id && !mine
        if (!current || (!mine && (restarted || !current.holder || !current.until))) {
          putLease.run(namespace, id, node.id, node.instance, node.address, (current?.epoch ?? 0) + 1)
        } else if (mine) {
          putLease.run(namespace, id, node.id, node.instance, node.address, current.epoch)
        }
        beat.run(node.id, node.instance, Date.now() + ttl)
        lease = shown(leaseRow(namespace, id)!)
      })
      return lease!
    },
    heartbeat: async (node, ttl, held) => {
      const lost: Array<{ namespace: string, id: string }> = []
      transaction(() => {
        beat.run(node.id, node.instance, Date.now() + ttl)
        for (const { namespace, id, epoch } of held) {
          const lease = leaseRow(namespace, id)
          if (!lease || lease.holder !== node.id || lease.instance !== node.instance || lease.epoch !== epoch) {
            lost.push({ namespace, id })
          }
        }
      })
      return lost
    },
    leaseOf: async (namespace, id) => {
      const lease = leaseRow(namespace, id)
      return lease && shown(lease)
    },
    holdersIn: async (namespace) => db.prepare(`
      SELECT DISTINCT l.holder, l.address FROM leases l
      JOIN nodes n ON n.id = l.holder AND n.instance = l.instance AND n.until > ?
      WHERE l.namespace = ? AND l.holder <> ''`)
      .all(Date.now(), namespace) as Array<{ holder: string, address: string }>,
    releaseLease: async (namespace, id, node) => {
      db.prepare("UPDATE leases SET holder = '', instance = '' WHERE namespace = ? AND id = ? AND holder = ?")
        .run(namespace, id, node)
    },
    prune: async (namespace, id, { before, upTo }) => {
      transaction(() => {
        const which = 'namespace = ? AND id = ? AND at < ? AND seq <= ?'
        const { last } = db.prepare(`SELECT max(seq) AS last FROM log WHERE ${which}`)
          .get(namespace, id, before, upTo) as { last: number | null }
        db.prepare(`DELETE FROM log WHERE ${which}`).run(namespace, id, before, upTo)
        // In the stream: a reader that had not read what went reads the document whole
        if (last !== null) {
          db.prepare(`INSERT INTO pruned SELECT namespace, id, ?, ?, incarnation, ?
            FROM documents WHERE namespace = ? AND id = ?`).run(last, Date.now(), position(), namespace, id)
        }
        // A signature is what proves the rest: it is never let go
        db.prepare(`UPDATE history SET payload = NULL WHERE namespace = ? AND id = ?
          AND json_extract(entry, '$.until') < ? AND json_extract(entry, '$.kind') <> 'signature'`)
          .run(namespace, id, before)
      })
    },
    changes: async (after, limit, options) => {
      const from = after ? Number(after) : 0
      const namespace = options?.namespace ?? null
      // One read, so a write committing meanwhile is in all of it or none
      db.exec('BEGIN')
      try {
        const read = (sql: string) => db.prepare(
          `${sql} WHERE x.position > ? AND (? IS NULL OR x.namespace = ?) ORDER BY x.position LIMIT ?`
        ).all(from, namespace, namespace, limit) as Array<Record<string, string | number | null>>
        const joined = 'JOIN documents d ON d.namespace = x.namespace AND d.id = x.id'
        const rows: Array<{ position: number, change: ChangeOf }> = [
          ...read('SELECT x.* FROM documents x').map((row) => ({
            position: Number(row.position),
            change: { ...where(row), kind: 'created' as const, type: String(row.type), at: Number(row.created_at) }
          })),
          ...read(`SELECT x.seq, x.at, x.layer, x.actor, x.paths, x.position, x.namespace, x.id, d.incarnation
            FROM log x ${joined}`).map((row) => ({
            position: Number(row.position),
            change: {
              ...where(row), kind: 'log' as const,
              entry: {
                seq: Number(row.seq), at: Number(row.at), layer: String(row.layer) as Layer,
                actor: JSON.parse(String(row.actor)) as ActorKeys,
                ...(row.paths !== null ? { paths: JSON.parse(String(row.paths)) as Path[] } : {})
              }
            }
          })),
          ...read(`SELECT x.*, d.incarnation FROM records x ${joined}`).map((row) => ({
            position: Number(row.position),
            change: {
              ...where(row), kind: 'record' as const,
              record: {
                seq: Number(row.seq), logSeq: Number(row.log_seq), kind: String(row.kind), at: Number(row.at),
                actor: JSON.parse(String(row.actor)) as string,
                ...(row.on_behalf_of !== null ? { onBehalfOf: JSON.parse(String(row.on_behalf_of)) as string } : {}),
                data: JSON.parse(String(row.data)) as unknown,
                ...(row.record_id !== null ? { id: String(row.record_id) } : {})
              }
            }
          })),
          ...read(`SELECT x.info, x.position, x.namespace, x.id, d.incarnation FROM versions x ${joined}`)
            .map((row) => ({
              position: Number(row.position),
              change: { ...where(row), kind: 'version' as const, version: JSON.parse(String(row.info)) as VersionInfo }
            })),
          ...read(`SELECT x.entry, x.position, x.namespace, x.id, d.incarnation FROM history x ${joined}`)
            .map((row) => ({
              position: Number(row.position),
              change: {
                ...where(row), kind: 'history' as const,
                entry: JSON.parse(String(row.entry)) as Omit<HistoryEntry, 'payload'>
              }
            })),
          ...read('SELECT x.* FROM pruned x').map((row) => ({
            position: Number(row.position),
            change: { ...where(row), kind: 'pruned' as const, upTo: Number(row.up_to), at: Number(row.at) }
          })),
          ...read('SELECT x.* FROM deleted x').map((row) => ({
            position: Number(row.position),
            change: {
              ...where(row), kind: 'deleted' as const, at: Number(row.at),
              ...(row.by_ !== null ? { by: String(row.by_) } : {}),
              ...(row.head_seq !== null
                ? { head: { seq: Number(row.head_seq), hash: String(row.head_hash) } }
                : {})
            }
          }))
        ]
        rows.sort((a, b) => a.position - b.position)
        const taken = rows.slice(0, limit)
        const changes: Change[] = taken.map(({ change }) => ({ ...change, id: changeId(change) }))
        return { changes, next: String(taken.at(-1)?.position ?? from) }
      } finally {
        db.exec('COMMIT')
      }
    },
    addPeople: async (namespace, id, people) => {
      whileThere(namespace, id, undefined, () => {
        const put = db.prepare('INSERT OR REPLACE INTO people VALUES (?, ?, ?, ?)')
        for (const [key, person] of Object.entries(people)) {
          put.run(namespace, id, key, JSON.stringify(person))
        }
      })
    },
    people: async (namespace, id) => Object.fromEntries(
      (db.prepare('SELECT key, person FROM people WHERE namespace = ? AND id = ?').all(namespace, id) as Array<{ key: string, person: string }>)
        .map((row) => [row.key, JSON.parse(row.person) as Person])
    ),
    erasePerson: async (key) => {
      db.prepare('DELETE FROM people WHERE key = ?').run(key)
    },
    clientHolder: async (namespace, id, client) =>
      (findClaim.get(namespace, id, client) as { principal: string } | undefined)?.principal,
    claimClient: async (namespace, id, client, principal) => {
      const row = findClaim.get(namespace, id, client) as { principal: string } | undefined
      if (row) {
        return row.principal === principal
      }
      let claimed = false
      whileThere(namespace, id, undefined, () => {
        insertClaim.run(namespace, id, client, principal)
        claimed = true
      })
      return claimed
    },
    delete: async (namespace, id, by) => {
      // The lease ended first, with the next epoch: a node still holding the
      // document writes nothing more to it
      // All at once: nobody takes the lease and writes between the two
      const fence = "UPDATE leases SET holder = '', instance = '', address = '', epoch = epoch + 1"
      const tables = [
        'documents', 'layer_checkpoints', 'log', 'records', 'versions', 'history', 'claims', 'people',
        'pruned'
      ]
      // Kept that each was deleted, so its id is not used again, each at a
      // position of its own in the stream
      const keep = db.prepare('INSERT OR IGNORE INTO deleted VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      const which = id !== undefined ? 'namespace = ? AND id = ?' : 'namespace = ?'
      const named = id !== undefined ? [namespace, id] : [namespace]
      transaction(() => {
        db.prepare(`${fence} WHERE ${which}`).run(...named)
        const gone = db.prepare(`SELECT id, incarnation FROM documents WHERE ${which}`)
          .all(...named) as Array<{ id: string, incarnation: string }>
        const at = Date.now()
        for (const document of gone) {
          const head = loadHistoryHead.get(namespace, document.id) as
            { seq: number, hash: string } | undefined
          keep.run(namespace, document.id, at, by ?? null, document.incarnation, position(),
            head?.seq ?? null, head?.hash ?? null)
        }
        for (const table of tables) {
          if (id !== undefined) {
            db.prepare(`DELETE FROM ${table} WHERE namespace = ? AND id = ?`).run(namespace, id)
          } else {
            db.prepare(`DELETE FROM ${table} WHERE namespace = ?`).run(namespace)
          }
        }
      })
    },
    close: async () => {
      db.close()
    }
  }
}
