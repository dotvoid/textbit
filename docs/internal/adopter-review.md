# The adopter review: what lands before 3.0

On 23 November 2026 a project moving from textbit 2, Y.js 13 and Hocuspocus reviewed the `v3`
branch at `85acad4`. Its findings are kept here by their labels: S for the server and the
write pipeline, C for the client, T for core, and M for the majors.

The rule for sorting them: after 3.0 only additions are allowed. So everything that is wrong,
and everything whose shape would change later, lands before 3.0. Pure additions come in 3.x.

## Decided

- **The 2.x break stays clean.** No `fromV2Plugin`, deprecated aliases or codemod. No
  2.x documents in production, so T1 is answered by dropping the old form: a 2.x document
  comes in as a value, read with `fieldToValue` and seeded anew.
- **`host()` needs its cache given.** `sqlite(path)` for one node, `postgres` for several,
  `memory()` only when chosen. Storing the host's JSON is retried and its failures reported.
  `close()` goes on past a document that fails.
- **Stored entries name people by key.** Log entries, records, versions and comments hold `kind:id`.
  Names live only in the register, `server.erasePerson(key)` empties a person's entry, and
  presence sends only the fields the host chooses. Whether history stays attributable after
  erasure is each host's call.

## Before 3.0

Blockers: S1 to S7, C1, C2 and T1.

Majors that are bugs, or that change a stored, sent or public shape:

- **Server:**
  - M1: verification can require signatures, and pruning keeps them;
  - M2: `onSave` answers the client and runs outside the queue;
  - M4: `expiresAt` on `Authenticated`, `server.reauthorize(match)` and `server.disconnect(key)`.
    Renewing ahead of expiry stays the client's job; telling it when is a 3.x addition;
  - M5: as decided above;
  - M6: checkpoints, repairs, leases and `send` report to `onError`; a failing checkpoint no
    longer fails the write it follows; a handshake finishing after `close()` began is turned
    away. `stats()` and a health route are 3.x;
  - M7: `HostStore.delete`, and `store` gets `{ seq, incarnation }`; a delete waits for an
    unload under way. From "decide before 3.0": `settled` and `unloaded` take one object, and
    seeding is `Storage.seed`, which wrappers pass through (both later superseded: `host()` is an
    export only, and records and versions are read from the log);
  - M8: Postgres tables carry `schema_version`, refused when another; `postgresSchema()`
    exports the SQL; `createTables: false` leaves creating them to the host;
  - M9 and M10: a write that could not be stored closes the connection, so the client sends it
    again; a history entry that could not be stored is kept and sealed again; a stored record
    is not failed by its history entry. The client's record id is stored with the record
    (`DocumentRecord.id`, a `record_id` column), so a record sent again is stored once across
    restarts and nodes;
  - M11 and M12: a closed schema and `optional` enforced;
  - M14: debounces with a maximum wait;
  - M13, in part: held updates only from writers.
- **Client:**
  - M16: `flush()`, kept apart from versions;
  - M17 and M18: records counted as unsaved, and an `unsaved` event;
  - M19: `signal` and `timeout`;
  - M20 and M21: rebuilding aside, and the shape of a rejection;
  - M22: no presence until an editor sets it;
  - M24: MCP results once the server accepts;
  - from M23, timers `unref`'d.
- **Core:**
  - M25, in part: the anchor fallback searches the following blocks, a split keeps the larger
    half's node, and the limits are documented;
  - M26 to M29: binding a wrapped editor, blocks without ids, composition, undo's selection;
  - M31: agent runs' UndoManagers.

Also before 3.0:

- the whole "decide before 3.0" list;
- the documentation that does not match the code;
- the smaller things that are bugs.

## 3.x, as additions

- M13, the rest: id sets kept as the document changes, claim holders cached and capabilities
  memoized.
- M15: new model kinds (`set`, `nullable`, `json`, maps, `variant`, constraints, validators
  for records). The `date` and `oneOf` fixes are not additions and land before 3.0.
- M23: an open mode for writing, and pools.
- M30: reconciling only the range a remote change names.
- The stream: `Storage.changes(after, limit)` over the positions the stores keep, an outbox with a
  position per consumer, and a gap told to a reader behind a prune.
- The "make adopting easy" list: local copies in IndexedDB, a React package, inferred types,
  events with an outbox, `stats()`, and a minimal-diff `writeFieldValue`.

## Creating documents (a later request, 25 November 2026)

Only code in the server process can create a document (`server.create`). Importers, ingest
workers, scheduled jobs and other backends with a service token would each write the same rpc
around it with their own permission check, since `create` asks neither `authorize` nor the
policy. Today it returns `Promise<void>`, throws whatever storage gives when the document
exists, and a retry after a timeout cannot tell "created by me" from "already there".

Before 3.0, as they change a public shape:

- **K1, a create that answers.** `server.create` returns a result, as `transact` does:
  `{ ok: true, seq, incarnation }` or `{ ok: false, code: 'exists' | 'invalid' | 'not-allowed'
  | 'not-found' }`, with the issues for `invalid`. No throw.
- **K2, idempotent create.** For example `{ ifAbsent: true }`: a document already there with
  the same type answers `{ ok: true, existed: true, seq, incarnation }`, so a retry is safe.
  Decided: creating an id that was deleted is refused with `exists`, as ids are permanent and
  deleted means deleted. Today a delete removes every row but the lease, so this needs a
  tombstone per deleted document: namespace, id, when and by whom, no content.

3.x, as additions, unless K1 and K2 settle them:

- **K3, create judged as the caller:** `server.as(auth).create(...)`. `authorize` gives roles
  in the namespace, else `not-found`; then one place decides on the content, either the type's
  policy run with no content and the initial JSON as next, needing write on every path, or a
  `canCreate` on the type.
- **K4, `client.create(namespace, id, type, initial, options)`** over the socket, with K3's
  result and checks, and `signal` and `timeout` as `open` and `rpc` have.
- **K5, optional:** `open(..., { create: { type, initial } })`, create if absent then open, in
  one round trip.
- **K6, attribution:** the creator (with `onBehalfOf` for a service acting for a person) is who
  the first history entry and the register name, not the system.

Done: K3, K4 and K6. The policy decides, on the content as it would be, with `paths` its
fields; no `canCreate`. `client.create` is its own frame, answered with the result. Only a
service gives `onBehalfOf`. K5 done too: `open(..., { create })`, one round trip.

## Done

Each fix is listed here as it is merged, with its commit.

- M2: `onSave` runs outside the queue; a throw goes to `onError` and rejects the client's
  `save()`.
- M1: `verifyHistory` takes `requireSigned` and says `signedThrough`; an export ends signed;
  retention keeps signatures.
- T1: dropped rather than fixed. Editors no longer read or move 2.x's `properties` attribute,
  and `migrateField()` is gone; 2.x documents come in as values.
- S1, C1, C2: an `authenticate` that throws is tried again; a refused token after the welcome
  asks for a new one, keeping everything; one person per client; `setToken` keeps a function;
  `onError`.
- S2: `host()` needs its cache; a failing store is retried and reported; unloading retries;
  `close()` stops taking connections and goes on past a failing document; `listen()` rejects
  on a port in use.
- S3, S7: `transact` returns a result, refuses what `authorize` turns away, takes `records`
  (judged before, stored in one append) and `ifSeq`; `read` gives `seq` and `incarnation`;
  `rpc` handlers get `server.as(auth)`.
- S4, S5, S6: key repairs never delete; only what writes broke is repaired; unseen new items
  from writers are stored. A type `version` with a `migrate` hook is an addition, for 3.x.
- M5: everything stored names people by key: log, records, versions, comments, history. Names
  only in the register, for every type, sent as `people` with the document and a `PEOPLE`
  frame as it grows; `server.erasePerson(key)` and `Storage.erasePerson`; the `presence`
  option, default the name, for presence entries and awareness alike.
- M4: `expiresAt` on `Authenticated` closes the connection when it passes;
  `server.reauthorize(match)` and `server.disconnect(key)`, on this node.
- M6: checkpoints, repairs, leases and `send` report to `onError`; a failing checkpoint no
  longer fails the write it follows; a handshake finishing after `close()` began is turned
  away.
- M7: `HostStore.delete`, and `store` gets `{ seq, incarnation }`; a delete waits for an unload
  under way; `settled` and `unloaded` take one object; seeding is `Storage.seed` (later
  removed, with `host()` an export only).
- M8: Postgres tables carry `schema_version`, refused when another; `postgresSchema()` exports
  the SQL; `createTables: false` leaves creating them to the host.
- M9, M10: a write that could not be stored closes the connection, so the client sends it
  again; a history entry that could not be stored is kept and sealed again; a stored record is
  not failed by its history entry. The client's record id is stored with the record
  (`DocumentRecord.id`, a `record_id` column), so a record sent again is stored once across
  restarts and nodes.
- M11, M12: the type is closed. An attribute it does not have, a text field, object or list
  replaced or removed, or a change it cannot place is refused as `invalid`, from anyone, in the
  content and the suggestions; the policy never sees empty `paths`. `writeField` refuses a
  node that is there. A value not `optional` is required: `fieldIssues` finds it missing, a
  person's removal is repaired, and `createContent`, `addItem` and `writeField` check their
  JSON (`valueIssue`). Stored content opens unchecked, so a changed type never locks a
  document out.
- M13, in part: an update that arrives early is held only for who may write its layer; anyone
  else's is refused at once, so a reader cannot make every write retry what it parked.
- M14: settling, repairs and watcher projections wait for a pause in the writes, but never more
  than five times their delay after the first, so steady writes no longer put them off.
- From M15, the fixes: `date()` is a day alone; `dateTime()` is a moment and needs its zone;
  `oneOf` takes numbers too.
- M16, M17, M18: `handle.flush()` resolves once everything so far is stored and rejects on a
  refusal or a close; `client.close({ flush, timeout })`; `save()` stays the version. Records
  count as unsaved, so a released document with a record waiting is kept until it is stored.
  An `unsaved` event, and `client.hasUnsavedChanges` and `client.unsaved()`, released
  documents included.
- M19: `open`, `watch` and `rpc` take `{ signal, timeout, offline: 'reject' }`, letting go of
  what they waited for when they give up. `ready` stays a promise.
- M20, M21: a rebuild builds the new Y.Docs aside and swaps once the server's state is in
  them, `handle.rebuilding` meanwhile; what is typed into the old one comes with `rebuilt` as
  `typed`. A rejection has `layer`, `updates` of that layer only, `dropped` for others (the
  fork's suggestions with the content) and `previous`, frozen copies. `paths` and a write-back
  helper wait: the first changes the REJECTED frame, the second is an addition.
- M22: a document's awareness starts as `null`; the cursor, pending drops and an agent's
  presence set it through core's `setPresenceField`, which makes the state when there is none.
  `AwarenessLike` is now `getLocalState` and `setLocalState`.
- M24: the MCP module's writing tools answer once the server stored the change (`flush`), a
  refusal as an error; the connection asks for the caller's latest token; a rebuilt document's
  editors and handle are released. `document_set_field` checks values with `valueFits`.
- From M23: the client's ping, grace and awareness timers are `unref`'d; reconnecting holds
  the process only while something waits to be stored. The write mode and pools are 3.x.
- M31: `run.release()`, and an agent keeps the twenty latest finished runs undoable, letting
  older ones' UndoManagers go.
- M26: `prepareBinding(editor)` is public, for binding an editor of your own after its plugins
  wrap it; the guide says to bind at the core or prepare first. A wrapped `apply` cannot be
  told from Slate's own, so it is documented rather than detected.
- M27: blocks without ids are matched by place and type, so a remote change updates them in
  place and the caret stays; `repairField` gives every element without an id one.
- M29: a shared editor's undo puts the selection back, kept as relative positions in the stack
  item's `meta`; redo puts it where it was at the undo.
- M28: others' changes are held while the editor composes (`isComposing`, slate-react's from
  `Textbit.Root`) and applied when it ends; an own operation made meanwhile is moved through
  them. Others' formatting splits, marks and joins leaves instead of reinserting the block.
  Not yet tried with a real input method in a browser.
- M25, in part: Enter keeps the Y.js node for the larger half, so typing and positions there
  survive; a comment's quote is looked for in the five blocks after its own; the collaboration
  guide says what joins, splits and moves can lose, and recommends id plus quote beside a
  position. Joins and moves as they were.
- Claims keyed by `kind:id`: a person and a service with the same id no longer share client
  ids. Stored claims change; reset stores made before.
- Reserved actor ids: `service:system`, `server`, `y-quorum` and `node:*` are refused from
  `authenticate`, `create` and `transact`, and documented.
- `epoch`: a required argument on every write, `undefined` on a single node; `Storage.fencing`
  says a store refuses stale writes, and a node will not start without it and `lease`.
- `sqlite` moved to `@dotvoid/y-quorum/sqlite`: the main entry no longer loads `node:sqlite`.
- `on` returns a stop function on the client, document and watch handles.
- `TBEditor` has `undo()`, `redo()` and an optional `history`, not slate-history's
  `HistoryEditor`; an element's `class` no longer allows `'leaf'` (a mark plugin's still does).
- Core's main entry no longer re-exports Slate's values and types: one `Text`, the plugin.
- `lib0` is a peer of core, the client and the server, shared with Y.js. The Y.js peers stay
  exact until Y.js 14 is final; the package versions become 3.0.0 at the release.
- The client's main entry is the client alone, with the model's and the protocol's types; the
  model's functions are in `/model`, so a worker loads no Slate. `./protocol` is internal.
- Layers a type lacks: `handle.layers` says which it has; `handle.comments` throws for a type
  without comments; the empty Y.Docs stay, and writes there are refused as before.
- `properties` hold JSON (`TBJsonValue`); a property schema may say `object` or `array`.
- The policy reads `content` and `next` through a `ContentView`, `get(path)` as JSON, never
  the live `Y.Node`s.
- `handle.synced` and a `synced` event: in step with the server, also after reconnecting.
  `open()` resolves once the document can be worked on: the server's state today, a local copy
  once there are local copies.
- Documentation fixed: `lang`'s default, cursors outside `Textbit.Root`, `ready` and an
  unreachable server, the `delta` example (deep, and rebound after a rebuild), the grace period
  and `close()`, `hasUnsavedChanges` after a rejection, the client README's binding, and the
  versions y-quorum and its client get. The package.json versions are set at the release.
- Smaller, client: presence listeners are wrapped; a socket that cannot be made is tried again;
  `online` and `visibilitychange` reconnect or check; offline typing is merged per layer and
  claim; `version()` and `compare()` say to destroy what they give; `save`, `restore` and
  `review` refuse a released handle; watch paths may be segments, field names hold no dot or
  leading `#`; `rpc<T>`.
- Smaller, server: presence names to a follower only documents it may read.
- Smaller, server: `maxDocuments` caps what one server holds loaded.
- Smaller, server: `exportHistory` is an async iterable of lines, read a page at a time
  (`Storage.history` takes a `limit`); `verifyHistory` checks one as it reads.
- Smaller, server: `s3` deletes what it put when the inner storage refuses a checkpoint or a
  version, and keeps trying to delete old checkpoints the bucket failed to delete.
- Smaller, server: `nodeTls` for nodes that reach each other over `wss`.
- Smaller, model: list positions are a standard fractional index with a random tail (short when
  appended, two inserts at one place apart); `itemsOf` sorts only when out of order;
  `keyInParent` reads the parent's attributes, not Y.js's private item; `repairCounts` are
  pruned; an OPEN bringing state without its incarnation is refused.
- Smaller, core: an editor clears only its own cursor, compares with what awareness shows, and
  takes its cursor with it when it stops; `Textbit.Root` rebinds only for the field or the
  renderer, and keeps its undo across that (`bindField`'s `undoManager`); `shared.batch` makes
  an agent's edit one Y.js transaction; `Editor.insertText` honours `at`; `withUniqueIds` keeps
  an index of ids across inserts; the guide says to seed every text field.
- `s3`: every checkpoint's objects go in a folder of their own (log position and a random part),
  so a failed write deletes only what it put, a create over an existing document leaves it be,
  and a stale delete never reaches a newer document. Fixes a regression from the cleanup above.
- A socket's `error` is listened for: a frame over the limit closed the whole process.
- `host()` is an export only: `HostStore.load`, `Storage.seed` and making documents from the
  host's JSON are gone, so a deleted document stays deleted. Documents are made from JSON
  through `server.create`, always checked against the type. Ids are documented as permanent.
- A person's write the policy refuses is stored and undone by the server's repair, kept in the
  log and history; the client gets `reverted` and is not rebuilt. Only openings whose client id
  is held for the person (writers, now or before); readers, agents and code are still refused;
  at most 50 per opening.
- Presence: an opening's awareness is taken for its own client id only, at most 64 KiB; a
  clock no later than the server's is moved on, and the client forgets others' clocks on a
  disconnect, so cursors show again at once after a reconnect.
- Opening: an OPEN's header is checked; openings and loads under way count against the limits
  and `maxDocuments`; a failure while opening is answered `unavailable` and the document let
  go; the client asks again for `unavailable`, waiting longer each time; a document closed for
  good hands back what was never stored as `rejected` before `closed`.
- Connection: a socket says HELLO within `helloTimeout`; `authenticate` and `authorize` answer
  within `authTimeout`; the client sends a change larger than a frame in parts (one value
  larger than any frame is handed back as `over-limit`), merges offline typing up to 1 MiB,
  keeps its backoff until a document has opened, connects at once on `setToken` or waking from
  `unauthenticated`, and gives a busy connection longer before taking it for dead. The default
  frame is 16 MiB.
- Storage: an unload checkpoints only when the log moved; `host()` never gives the same JSON
  twice; settling stores outside the document's queue, one at a time; a load past what the host
  had settles; a failed append lets the document go, to be read again from the log; a client
  more than 32 MiB behind is let go of (1013).
- Frames about a document whose OPEN is under way wait for it (a CLOSE or a call sent meanwhile
  is no longer lost); a frame that fails is answered: a failed RESULT for a call, the client let
  go to send again for a write or a record.
- Smaller: a reader's update is refused before anything is looked up; a failing `rpc` reaches
  `onError`; pongs find their connection directly. The guide says to check `Origin` when
  trusting cookies, to version an `s3` bucket, and that an acknowledgement is as durable as the
  database's commit.
- Namespaces and ids are checked: letters, digits, `_ . : -`, 1 to 128 of them, by `create`
  and at OPEN. Every store keeps when a document last changed (`updated_at`, moved on by each
  append), and `server.read` returns it as `updatedAt`.
- K1 and K2: `server.create` answers `{ ok, seq, incarnation }` or `{ ok: false, code, reason }`
  (`exists`, `invalid`, `not-allowed`), throwing only when storage fails; `{ ifAbsent: true }`
  answers a document of the same type already there with `existed: true`; options are
  `{ actor, ifAbsent }`. Stores keep a deleted id (when, and by whom given to `server.delete`),
  `Storage.create` answers `created`, `exists` or `deleted`, and a deleted id is never used
  again. K3 to K6 stay for 3.x.
- The log is the stream. `append` keeps its shape. A log entry has `paths`, relative to its layer,
  for every writer, repairs included; absent means anything may have changed. A record has
  `logSeq`, the entry it came with or the log position it was made at. `sqlite` and `postgres`
  give every created, log, record, version and deleted row a position across documents
  (Postgres: the transaction's `xid8` and a sequence, read below the oldest open transaction;
  SQLite: a counter, in commit order). The deleted marker keeps the incarnation. Event ids
  are `incarnation:created`, `:log:seq`, `:record:seq`, `:version:id` and `:deleted`.
  `HostDocument` stays content and comments; records and versions are read from the log.
  Reading the stream (`changes(after, limit)`), the outbox, and telling a reader behind a
  prune that there is a gap are 3.x, written into the contract.

## Next, as the adopter ranks it (25 November 2026)

Everything that changes a shape has landed. What lets an adopter switch, in their order:

1. **Prereleases** on the `next` dist-tag: textbit `3.0.0-next.N`, the others `1.0.0-next.N`,
   Y.js pinned exactly, so types, policies and server code are built against packages in CI and
   Docker, not a checkout. The publishing workflow already sends a version with `-` to `next`.
2. **Local copies in IndexedDB**, first of the 3.x work. Unsent and refused work survives a
   reload and a browser restart; one owner per person across tabs; a copy is purged on another
   incarnation, `not-found`, `not-allowed` and sign-out; and `handle.saving` tells "kept on
   this device" apart from "stored". The 3.x list above has the rest of what to get right. Done:
   `local: indexedDb()`, `person`, `kept-here`, `handedBack()` with what the person wrote,
   readable, `forget()`; tabs merge, no lock (see local-copies.md).
3. **Reading the stream across documents,** `Storage.changes(after, limit)`, over the stored
   positions, before the outbox built on it. Done: `changes` in `sqlite`, `postgres` and `memory`, with
   `pruned` in the stream.
4. **Model kinds,** in this order: a set of plain values, merged per value; `json`, a value set
   whole, last writer wins; rules on values (number ranges, string lengths); `nullable`. Maps
   and variants later. Done: `set()`, `json()`, `nullable`; ranges and lengths through
   Standard Schema (5).
5. **Value rules through Standard Schema,** as server-plan.md plans: a field or a whole type
   carries a validator (Zod, Valibot, ArkType) the server applies to written values. It covers
   rules on values without a rule language of our own. Done: `schema` on any field; a person's breaking
   write is undone as a policy refusal is, anyone else's refused `invalid`.
6. **Create judged as the caller** (K3, then K4).

Later: the React package (document and field hooks handling release, rebuilds and the
generation key), and types inferred from `defineType`. Types done: `ContentOf` and
`InitialOf`. React done: `@dotvoid/y-quorum-client/react`, an entry of the client rather
than a package of its own.

## At release

- Versions: textbit 3.0.0, the other packages 1.0.0. The peer ranges on `@dotvoid/textbit`
  (`^3.0.0 || ^2.1.0`) drop `^2.1.0`, which is only there while the workspace is at 2.1.0.
- Y.js stays pinned exactly until 14 is final.
