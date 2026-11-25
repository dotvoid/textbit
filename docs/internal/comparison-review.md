# y-quorum against other Yjs servers: what we learned

In November 2026 we compared y-quorum and its client, on the `v3` branch, with Hocuspocus,
Y-Sweet, y-redis (now y/hub, on Y.js 14 as we are), y-websocket with y-indexeddb, PartyKit's
y-partyserver and Automerge Repo, reading their code and issues, and with what Liveblocks and
Tiptap Collaboration promise in their documentation. Each reviewer read our code on its own.
This is the merged result: what more than one found counts for more.

The goal was not to match their features, but to learn where they handle security, stability,
data safety, offline work, architecture and usability better, or have thought of something we
have not.

## Fixed at once

- **A frame over the limit ended the server process.** The client sockets had no `error`
  listener, so `ws`'s "max payload" error was thrown, for anyone, before HELLO. Reproduced,
  fixed and tested (Hocuspocus review).
- **`s3` could delete the checkpoint a document loads from,** a regression from the cleanup
  fix: an unload checkpoint at the same position, refused by the database, deleted the live
  objects. A create over an existing document overwrote its objects; a stale delete could reach
  a newer document. Every checkpoint now has a folder of its own (PartyKit and Y-Sweet reviews).

## Bugs to fix before 3.0

No decision needed: each is wrong today. The number of reviews that found it is in brackets.

Server:
- **Awareness ids are not tied to their opening** [5]: any opening, a reader's too, can remove
  or replace another client's presence, and add thousands of states. Accept only the client id
  the opening named at OPEN; cap the states.
- **Awareness after a reconnect is ignored for up to 15 s** [3]: a removed state keeps its
  clock, so the same state sent again is dropped, on server and client. Delete the meta on
  removal; bump the clock on reopen.
- **A failed open is never answered** [5]: `authorize`, `load`, `place` or `owner.open` throwing
  sends no CLOSED, the client waits forever, and the owner is never unloaded. Answer
  `unavailable`, call `changed(owner)`.
- **Other frames with a ref are never answered on failure** [1]: records, versions, restore,
  review. Answer every frame with a ref.
- **Frames for an opening still being set up are dropped** [1], and a CLOSE during an OPEN is
  lost: the document stays open. Register the ref at once, queue until ready; handle a
  connection's frames in order.
- **Limits can be got round** [2]: concurrent OPENs pass `limits.open` and `maxDocuments`, and
  an unknown `mode` passes the open limit and reads without presence. Validate every header at
  the boundary; count openings before the first await.
- **No deadline before HELLO, no timeout on `authenticate` and `authorize`** [5]: idle sockets
  and a hung identity provider pin connections.
- **An append whose outcome is unknown leaves the document stuck** [1]: the log may have the
  entry and memory not, and every later write collides. Give up the document so it reloads;
  put a time limit on storage calls.
- **No backpressure** [2]: a client that stops reading grows the server's memory; one that
  floods frames queues them all. Close slow consumers; cap work in flight per connection.
- **A slow host store blocks the document's writes** [1]: settling runs in the queue. Take the
  JSON in the queue and store it outside, with a time limit.
- **Reading writes** [3]: unload always checkpoints and stores to the host, so browsing costs a
  write per document, and probing ids loads and seeds them. Store only when the document
  changed (the guide's "and when it is unloaded" changes).
- **The host's JSON stays behind after a crash** [3]: nothing settles on load. Settle once
  after a load that found writes past the checkpoint.
- **Updates from readers cost queries and copies before they are refused** [1]. Refuse at once
  when the opening may write no layer.
- **RPC errors** go to the client verbatim and never to `onError` [1].
- **The pong handler** scans every connection on every pong [2].

Client:
- **A change larger than a frame loops forever** [5]: the socket closes with 1009, the client
  reconnects and sends it again, nothing is stored or handed back.
- **Changes are lost when the server closes a document** [1] for any reason but a taken client
  id: no `rejected`, and `hasUnsavedChanges` turns false. `unavailable` is not retried though
  the guide says so.
- **The backoff resets at WELCOME** [3], so a server that welcomes and then drops is hammered
  every 200 ms by every client. Reset after a document opened, or after a stable while.
- **Large transfers on slow links are cut off** by the fixed 60 s silence timeout [2]. Do not
  declare a connection dead while sending or while an OPENED is due.
- **After signing in again, the new token can wait a minute** [1]: `setToken` and waking do not
  reconnect from `unauthenticated`.

Documentation:
- Checking `Origin` in `authenticate` when it reads cookies: browsers do not apply CORS to
  WebSockets [3].
- `host()` with SQLite on a disk that does not last loses acknowledged changes [1].
- With more than one node, an acknowledgement is as durable as the database's commit:
  synchronous replication, or failover loses acknowledged writes [1].
- For `s3`: turn on bucket versioning for the database's restore window [1].

## Decisions before 3.0

Each changes a stored or sent format, a public contract, or what the client promises.

1. **What a refused write costs offline.** Y.js clocks are contiguous per client, so one refused
   change drops everything after it in that layer: with local copies, days of work for one
   locked field. Either accept partly refused writes and repair away the forbidden part (the
   repairs exist), or state that offline work is all or nothing per layer.
2. **Document identity in the history.** The chain hashes `namespace/id`, so a document can
   never be renamed or moved. Either state that ids are permanent, or bind the chain to an
   identity of its own.
3. **History entries by writer.** Two people typing in turns make an entry, and a write, per
   turn. Whether one entry may cover several writers or gaps changes the stored format.
4. **The host contract with deletion.** A store on its way can land after a delete, and bring
   the document back. Fence `settled` and `unloaded` with the epoch, have `delete` wait for the
   owner, and make incarnations orderable.
5. **A stored "settled up to" position**, so the host's lag is known and can be caught up.
6. **A last-changed time** in the stores, for retention, audits and listing.
7. **Ids and namespaces validated**: type, characters, length. A host's S3 keys built from them
   can collide today (`team` + `b/doc` against `team/b` + `doc`).
8. **Too large a change**: split it, or hand it back as `over-limit`, and the default limit.

## For 3.x

- Local copies, from what y-indexeddb, Y-Sweet and Automerge got wrong: append a row per
  update and compact only what was read; keep the server's state vector, the pending claims and
  the refused updates; replace the copy at once on a rebuild; purge on another incarnation,
  `not-found`, `not-allowed` and sign-out; never throw from an update listener; a timeout on
  opening IndexedDB; quota, `persist()` and Safari's eviction; a schema version from the start;
  "kept on this device" apart from "stored"; the person known before WELCOME; one owner per
  person across tabs (Web Locks or a SharedWorker), never syncing unjudged changes between tabs.
- Listing documents, idempotent create, prewarm, active users from the server.
- Export and import of a whole document, versions and chain included.
- An HTTP handler over `server.as(auth)`, and calls forwarded to the node that holds a document.
- `maxConnections`, an `origins` option, a hook on the upgrade, a per-connection byte budget,
  an awareness size cap, a message hook, document size limits.
- Group commit of appends; checkpoints off the write path; one link per pair of nodes carrying
  many clients; batched lease renewal; evicting quiet documents with openings kept; a byte
  budget for loaded documents; quarantining a log entry that cannot be applied.
- Parallel unload on `close()`, a draining close code, `stopOnSignals`.
- Connection pause, sync age and close codes for the app, a probe after sending.
- Lifecycle events (opened, closed, refused, loaded, unloaded) with the planned outbox, and
  Standard Webhooks signing; version metadata, rename and delete; comments written from code.
- Revocation across nodes; whether a failing `authorize` on recheck closes the opening.
- Records and attributions sent since a position, not whole on every open.

## Deliberately different

- One owner per document with fenced leases, against stateless servers on a shared bus or
  replicas on every node: needed to judge writes, and safer.
- No BroadcastChannel between tabs: a tab must not take on changes the server may refuse.
- No periodic resync: acknowledgements and state vectors cover it.
- A new incarnation is another document: clients hand back only unacknowledged changes.

## Where we are ahead

Every reviewer found the same: an acknowledgement means stored, where the others save a
debounced snapshot or keep changes in a cache; fencing inside the write; incarnations keep
deleted documents deleted; writes judged per path, client ids owned, the schema enforced;
tokens renewed in a frame, never in the URL, with expiry and revocation; presence stamped by the
server; refused changes handed back; signed history, versions and records.

## From a stateless service (November 2026)

A second comparison, with a service in front of a document repository: stateless nodes, a
stream per document in Redis, the Y.js state a working copy saved by snapshots, writes not
judged, accountability by sessions and archives. Its answers do not fit ours: we store and
judge every write, and Y.js is the document. What it does well, taken our way:

### Scale

The other scales out by adding nodes and does little per write; we do more per write, by
design. Our first limits are a database write per change and memory per open document.

- **Group commit.** Writes judged while an append is under way go together in the next one;
  `append` already takes several entries. Each is still acknowledged only once stored. 3.x.
- **Checkpoints off the write path.** A checkpoint runs after the write that triggers it, not
  before its acknowledgement. 3.x.
- **Evicting quiet documents,** their openings kept, and a byte budget for loaded documents.
  3.x, already listed.
- **One link per pair of nodes.** 3.x, already listed.
- **The old log in object storage.** `s3` keeps checkpoints; it can also keep the log behind
  the last checkpoint in chunks, so everything is kept without the database growing. The
  stream's positions and ids stay as they are. 3.x.

### Approving what was seen

The other publishes only when the server has at least the state the user saw. Ours: a record
from a client takes `ifSeq`, as `transact` already does. The app flushes, then appends the
record at the log position it has (`handle.log`); a document that moved on meanwhile refuses
it with `conflict`. The record's `logSeq` then names exactly what was approved. Additive: an
optional field on the record frame. Before 3.0.

### Why something is not saved

The other tells the person why work waits, apart from what caused it. Ours: the handle gives
one answer, `handle.saving`, from what the client already knows: `saved`, `sending`,
`offline`, `waiting` (an update waits for what it depends on), `retrying` (the server was
`unavailable`), with an event when it changes. Refused and reverted work keep their events.
Client only, additive. Before 3.0.

### Work that may no longer be written

The other holds writers back while publishing. Ours never holds: a person's write the policy
no longer allows is stored, kept in the log, and repaired. The open question is what becomes
of it then. See the decision below.

### Readable history

The other groups changes into bursts and labels them for people. Our history entries already
fold one writer's turn, and log entries now carry `paths`. A helper reads them as people do:
who, when, which fields, words added and removed. Additive. 3.x.

### Pacing

A per-connection budget on the server (3.x, listed) and a client that paces itself under it,
from the limits WELCOME gives. 3.x.

### Local copies and rescue

Already on the 3.x list. Added: work handed back that cannot go into its document, after it
was deleted and made again, can be made into a new document with `client.create` (K4), so it
is never only in the app.

### Decisions to take

- What becomes of a person's write repaired away: only in the log, or also offered back, for
  example as a suggestion in a type that has suggestions.
- Whether `claim` and `held` keep their names; both mean something else in the other system.
