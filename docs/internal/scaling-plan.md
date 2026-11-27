# Many tenants, many nodes

Decided 27 November 2026, for a SaaS with thousands of tenants (namespaces), after reviews from
four angles: operations, traceability, architecture and security. Each was asked to favour the
simplest design that reaches the goal. No new infrastructure: the database, and S3 where a host
has it.

The goals: a node that dies costs seconds of waiting, never work; no tenant can crowd out the
others; the history stays whole through every change of hands; other systems can follow each
tenant's changes.

Built on 27 November 2026, each with a test that fails without it: items 1 to 7, 9 and 10 as
below; item 8 as measured; item 11's deleting, with moving old log entries to S3 still waiting.

Still open from the reviews: a periodic check of every document's chain, reported when broken;
`prune` taking the epoch itself rather than relying on the checkpoint before it; node and
namespace in every `onError` context; a runbook (finding a document's holder, forcing a move,
what 1012 and 1013 mean to clients); guidance on pool size per node; relays between nodes per
client, to measure under load; and, from the first release on, stores that accept the tables
of the version before, so a format change needs no downtime.

## In order

1. **Close the holes in node trust and before authentication.** A link between nodes may send
   only node frames. A node's token names the node that made it and the node it is for, and
   lives 30 seconds; a relay ends when the client's session does. Before HELLO a frame may be
   at most 16 KiB, and there are limits on connections (`maxConnections`) and on greetings
   waiting for `authenticate`. Following presence has a limit.
2. **A load and failure test,** in the repository: many clients over many namespaces, nodes
   killed and paused, the store cut. After a run, every document's history verifies and
   covers its log, log positions have no gaps, every acknowledged write is there, and every
   row is in the stream once. `server.stats()` gives what an operator needs to see.
3. **The log keeps what the history needs.** Each log row keeps how it folds into history
   (kind, refs, connection), the epoch it was written under, and the node that relayed it, so
   a node taking over seals exactly the entries the old one would have, and every change of
   hands shows in the log. A deleted document keeps its last history head. A node in a
   cluster writes nothing without a known epoch. Times never go back across a takeover.
4. **Liveness per node.** Each node writes one row (`nodes`) per round instead of renewing
   each lease. A lease is held while its holder's row is alive; a node that finds the holder's
   row run out takes the document with the epoch raised. A node renewing its own lease keeps
   its epoch, so a pause does not send its clients away. Each start is a new instance, so two
   processes with one id never share an epoch, and a restarted node takes its documents back
   at once. The default lease becomes 5 seconds. No guessing from refused connections.
5. **Stepping down and health.** A node whose heartbeat has not succeeded within the lease
   lets its documents go, refuses openings with `unavailable` and reports not ready until the
   store answers again. `/livez` never asks the store; `/readyz` reports the last heartbeat.
   Neither says anything about tenants. Hosts give the store a statement timeout.
6. **Draining.** `close()` reports not ready, keeps its heartbeat while it lets documents go,
   several at a time, and releases each lease as soon as its document is stored.
7. **Quotas per namespace,** per node, in memory: documents loaded, openings, writes per
   second, document size, with defaults on. Fast writers are slowed, never refused: a refused
   write would be stored. Loads at once are capped, so a node taking over many documents does
   not fall over.
8. **One statement a write.** Measured first: a write cost an append and a lookup of whose
   its client ids are. Claims never change while a document lives, so a document now looks
   each up once. Group commit (writes queued behind an append going in the next one) waits
   until a measurement shows one document taking more writes than a round trip at a time
   allows; never across documents, where one stale lease would fail the others.
9. **Presence across nodes,** asked over the follower's own relays, so each node filters for
   the follower as it does today.
10. **Following each tenant:** stored positions per consumer, a stream read per namespace, and
    history heads in the stream. Delivering (webhooks) stays the host's: the library makes no
    outgoing requests. Readers poll; no notifications.
11. **S3:** deleting reaches everything a document left in the bucket, retried until it does.
    Moving old log entries to S3 waits until database size is a measured cost.

## Measured

`npm run load` in `packages/y-quorum` runs a fleet in one process and prints what it saw; the
sizes come from `LOAD_*` variables (see `load/fleet.ts`). `tests/fleet.test.ts` is the small
version that runs with the tests: a node crashes and the store fails while people type, and
every document is checked afterwards.

Before the changes below, on 27 November 2026, PGlite, 3 nodes, 200 documents in 50 tenants,
60 writers at 2 writes a second: 5.1 statements per write (lease renewals among them), appends
at p50 0.5 ms and p99 about 2 ms, about 150 to 270 KiB of heap per open document, test
clients in the same process included.

After liveness per node (item 4), the same run: 4.5 statements per write, appends at p50
0.3 ms and p99 0.9 ms. Keeping leases went from about 54 statements a second (one per document
every 3.3 s) to one heartbeat per node every 1.7 s. What is left per write is the write itself:
the append, the register and the client id's claim.

Counting only while people type (`statementKinds` in the load run's output): 2.5 statements
a write before looking up claims once per document, 1.5 after. Left is the append itself, and
once per writer and document, the register and the claim of its client id.

## Left out, and why

- **Guessing a node dead from a refused connection:** a restarting process refuses too, and a
  partition times out instead. The heartbeat row answers the question without guessing.
- **Database notifications for readers:** a dedicated connection, poor behaviour behind
  connection poolers, and polling is needed anyway.
- **Quotas across the cluster:** they would need counting in the database. Per node is enough
  to keep one tenant from crowding a node.
- **Moving single documents to balance load:** needs a load signal; draining covers deploys.
- **Webhooks in the library:** requests to tenants' addresses bring server-side request
  forgery, retries and secrets into the server. Hosts deliver from the stream.
