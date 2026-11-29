# y-quorum, the server

y-quorum is a collaboration server for documents that people and agents write together. It
holds each document in memory, takes everyone's changes over WebSockets, and passes them on, as
any Y.js server does. What it adds is the reason it exists:

- **Typed documents.** A document is a tree of fields its type describes: rich text fields,
  plain values, objects and keyed lists. Comments, suggestions, records and history live beside
  the content, never in it.
- **Rules the server enforces.** Every change is judged before it is stored: by your policy for
  the content, by who wrote what for comments and suggestions. A document that becomes
  read-only is read-only for everyone at once. An agent can do no more than the person it acts
  for.
- **An accountable history.** Every change has an actor, decided by the server and never taken
  from what a client says about itself: the person, or the agent and the person it acted for.
  The history is a hash chain that can be exported, checked and signed.

`@dotvoid/y-quorum` is the server, for Node 22.13 or later. Its client is
`@dotvoid/y-quorum-client`, for the browser and for Node; see
[y-quorum, the client](./y-quorum-client.md). Both are built on Y.js 14 (`@y/y`).

```bash
npm install @dotvoid/y-quorum @dotvoid/textbit @dotvoid/textbit-plugins @y/y @y/protocols lib0 slate
```

## Starting a server

```ts
import { createServer, defineType, object, oneOf, text } from '@dotvoid/y-quorum'
import { sqlite } from '@dotvoid/y-quorum/sqlite'

const article = defineType('example/article', {
  content: object({
    title: text({ plugins: 'singleLine' }),
    body: text(),
    status: oneOf(['draft', 'published'])
  }),
  comments: true,
  suggestions: true,
  history: true
})

const server = createServer({
  types: [article],
  storage: sqlite('documents.sqlite'),
  // Who a token belongs to, and which namespaces they may enter
  authenticate: async (token) => {
    const user = await verifyToken(token)
    return user && {
      principal: { kind: 'person', id: user.id, name: user.name },
      namespaces: [user.team]
    }
  },
  // Their roles on one document; nothing when they may not see it
  authorize: ({ principal, namespace, id }) => rolesOf(principal.id, namespace, id)
})

await server.listen(1234)
```

`verifyToken` and `rolesOf` are yours: y-quorum has no users of its own.

- **`listen(port)`** starts an HTTP server of its own and resolves with it. To share a server
  you already have, `attach` it instead: y-quorum then serves its WebSocket upgrades.

  ```ts
  import { createServer as createHttpServer } from 'node:http'

  const http = createHttpServer(app)
  server.attach(http, { path: '/collab' })
  http.listen(8080)
  ```

  With `path`, it takes only upgrades to that path and leaves the others to the server's other
  listeners; without, it takes every upgrade. Clients then connect to
  `wss://example.com/collab`. TLS is the HTTP server's, or a proxy's in front of it.
- **`authenticate(token, request)`** is asked once per connection, with the token the client
  sends first and the HTTP request it came with. It returns the **principal** (`kind` is
  `'person'`, `'agent'` or `'service'`, with an `id` and a `name`; anything else you add, such
  as a colour, travels with it), the namespaces they may enter (or `'*'`), and whether agents
  may work through this connection (`agents`, `true` by default for people). Nothing refuses
  the connection. A throw is not a refusal: the token could not be checked, say the identity
  provider did not answer, and the client is told to try again (`unavailable`, close code
  1013). The error goes to `onError`. An `authenticate` that trusts a cookie in `request`
  must check its `Origin` header too: browsers do not apply CORS to WebSockets, so any page
  the person visits could otherwise connect with their cookie. A token sent in HELLO, as the
  client does, has no such risk.
- **`onError(error, { during, namespace, id })`** hears the errors the server deals with and
  goes on after: a token that could not be checked, a frame that failed, a checkpoint, repair
  or lease renewal that failed, a document that failed to unload. Without it they go to
  `console.error`.
- **`authorize({ principal, namespace, id, type })`** gives the principal's roles on one
  document, such as `['editor']`. Nothing, or `null`, means they may not see it: the client is
  told it does not exist. Without `authorize`, everyone is an editor everywhere they may enter.
- **Namespaces** are boundaries. Ids are unique within one, and nothing crosses from one to
  another: leases, presence and deletion work per namespace. A host with customers gives each
  their own; one without may still use several.

A connection says who it is once, in its HELLO; a second is refused. A token can be renewed
on an open connection (see the client guide). The renewed token must belong to the same
principal, or the connection is closed; its namespaces may change, and
documents in a namespace no longer allowed are closed. `authorize` is asked again for every
document the connection has open: clients are told their new capabilities, and documents they
may no longer read are closed. Connections relayed to other nodes renew with it.

**Sessions end.** `authenticate` may return `expiresAt`, in milliseconds since the epoch. A
connection whose token is not renewed by then is closed as unauthenticated (close code 4401).
A client with a token function asks it for a new one and comes back, keeping what it had open
and unsent, so have the client renew before the session runs out to avoid the gap. A token
that has already run out is refused.

When something changes in your own system, the server can be told at once:

- `server.reauthorize({ namespace?, id?, principal? })` asks `authorize` again for the open
  documents that match, say after someone's role changed. Clients are told their new
  capabilities, and documents they may no longer read are closed.
- `server.disconnect('person:alice')` closes every connection of that principal, as
  unauthenticated. Their client asks for a new token and comes back only if `authenticate`
  still lets it in, so revoke the session in your system first.

Both act on the node they are called on. With [more than one node](#more-than-one-node), call
them on each.

The other options:

| Option | Default | |
|---|---|---|
| `rpc` | | Functions clients call by name, see [Code in the server process](#code-in-the-server-process) |
| `onSave` | | Called when a client saves, see [Versions](#versions-and-restoring) |
| `limits` | `{ open: 500, watch: 2000, frame: 16 MiB }` | Documents one connection may open and watch, and the largest frame in bytes. Clients are told them when they connect, and send a change larger than a frame in parts. |
| `idle` | `5000` | Milliseconds a document stays loaded after the last connection leaves |
| `helloTimeout` | `10000` | Milliseconds a new connection has to say HELLO before it is closed. Until then a frame may be at most 16 KiB. |
| `maxConnections` | `20000` | Connections at once, relays from other nodes included. Past it a new one is closed with 1013, to come back later. |
| `maxGreetings` | `200` | HELLOs whose token is being checked at once. Past it a HELLO is refused as `unavailable`, to come back later. |
| `authTimeout` | `10000` | Milliseconds `authenticate` and `authorize` have to answer; past it, as if they had thrown, and the client tries again |
| `maxDocuments` | `10000` | Documents held loaded at most. Past it, those nobody has open go at once, and an opening that still finds no room is closed as `unavailable`, for the client to try again. `transact` and `read` are not held to it. |
| `quota` | see below | What one namespace may take of a node, so no tenant crowds out the others: `{ documents, writesPerSecond, documentBytes }`, or a function of the namespace giving them |
| `maxLoading` | `32` | Documents being loaded at once. Past it, an opening is closed as `unavailable`, to come back later: a node taking over many documents together does not fall over. |
| `plugins` | | The plugins of text fields, by the name each gives in `text({ plugins })`, `default` for none: what [repairs](#repairs) and checks go by |
| `repairAfter` | `100` | Milliseconds after a person's write before what it broke is repaired; under steady writes, at most five times that after the first |
| `settleAfter` | `2000` | Milliseconds after the last change before `host` gives an open document as JSON, at most five times that under steady writes; see [Giving a host its documents as JSON](#giving-a-host-its-documents-as-json) |
| `checkpointEvery` | `200` | Log entries between checkpoints |
| `signer` | | Signs the history, see [Signing](#signing) |
| `presence` | the name | What others see of someone in presence and awareness, beside their kind and id: `(principal) => fields`. See [Personal data](#personal-data). |
| `node`, `nodeSecret`, `leaseTtl` | | More than one node, see [More than one node](#more-than-one-node) |

## Document types

A type describes a document's content, one tree of fields, and the layers beside it. Server
and client read the same definition, so define types in a module both import.

```ts
import {
  boolean, date, defineType, id, json, list, number, object, oneOf, set, string, text
} from '@dotvoid/y-quorum'

const task = object({
  id: id(),
  title: text({ plugins: 'singleLine' }),
  done: boolean(),
  notes: text()
})

export const plan = defineType('example/plan', {
  content: object({
    title: text({ plugins: 'singleLine' }),
    status: oneOf(['draft', 'ready', 'published']),
    due: date({ optional: true }),
    meta: object({ slug: string(), words: number({ optional: true }) }),
    tags: set(),
    settings: json({ optional: true }),
    tasks: list(task, { key: 'id' })
  }),
  records: { 'status.changed': { description: 'The plan moved on' } },
  comments: true,
  suggestions: true,
  history: true
})
```

The client has the same functions in `@dotvoid/y-quorum-client/model`.

The type of a document's JSON comes from its definition, so it is not written twice:

```ts
import type { ContentOf, InitialOf } from '@dotvoid/y-quorum'

// As read: a plan's status is 'draft' | 'ready' | 'published'
type Plan = ContentOf<typeof plan>
// As made: text fields, objects, lists and sets may be left out
type NewPlan = InitialOf<typeof plan>

const read = (await server.read('team-1', 'plan-1'))!.json as Plan
```

`optional` fields may be absent, `nullable` ones may be `null`, `oneOf` and `set({ values })`
are their values, `json()` is any JSON, and a text field is textbit's value.

- **Plain values:** `string()`, `number()`, `boolean()`, `date()`, `dateTime()`, `id()` and
  `oneOf([...])`, each `optional` or not. `date()` is a day, `2026-12-01`; `dateTime()` is a
  moment, always with its zone, `2026-12-01T09:30Z` or `2026-12-01T10:30+01:00`. `oneOf` takes
  strings or numbers, and `1` is not `'1'`. A plain value is held as a Y.js attribute: two people
  setting it at once end with one value, the same on every client. One that is not optional is
  required: `server.create` refuses a document without it, and a person who removes it gets
  it back. `{ nullable: true }` lets it hold `null`, a value of its own, apart from not being
  there at all.
- **`json()`** is any plain JSON, set whole: the last writer's value wins, nothing is merged
  inside it. For what is replaced rather than edited together, such as a shape, settings or
  generated metadata.
- **`set()`** is strings, each there or not: two people adding or removing different ones at
  once both keep their change. `set({ values: [...] })` allows only those. As JSON it is an
  array, in order. Change one with `node.setAttr('winter', true)` and `node.deleteAttr('winter')`
  on the set's node, never by writing the whole array.
- **The type is closed.** An attribute the type does not have is refused, from anyone, and so
  is replacing or removing a text field, object or list that is there: that would lose what
  others type in it at the same time. No merge of valid writes does either.
- **Rules on values.** Any field, `object` and `list` included, takes a validator in the
  [Standard Schema](https://standardschema.dev) form, as Zod, Valibot and ArkType make them:
  `number({ schema: z.number().max(1000) })`, or `object({...}, { schema })` for the content
  as a whole. The server checks every write against the rules of the fields it touches, as
  JSON, and `server.create` checks them all. A person's write that breaks one is stored and
  undone, as one the policy does not allow, and the client is told with `reverted`; an
  agent's or code's is refused as `invalid`. Only what a write breaks counts: a document that
  broke a rule already, its rule changed since, still takes writes.
- **`text()`** is one textbit body, anywhere in the tree, inside list items too.
  `text({ plugins: 'singleLine' })` names the plugin configuration editors use for it. The
  name is yours: the server keeps it, the MCP module looks it up in the plugins it is given,
  and your app chooses plugins by it.
- **`object({...})`** groups fields.
- **`list(item, { key })`** is a list of objects, each with a key field unique in the list.
  Items are ordered by a position of their own, never moved: reordering changes only the
  position, so the text in an item keeps its identity, and the comments and suggestions
  anchored in it stay. Paths name an item by its key, such as `['tasks', '#check', 'notes']`.
- **Text fields are created with their parent.** `server.create` makes every field of the
  type, empty where no value is given, and a list item is added with all its fields. Two
  clients creating the same text field at once would lose one's text, so neither ever does.
- **`comments`, `suggestions`, `history`** and **`records`** are each opted into per type. A
  type for tags or preferences needs none of them.

Create a document from code, filled from JSON: text fields as textbit values, lists as arrays
in order.

```ts
const made = await server.create('team-1', 'article-1', 'example/article', {
  title: [{ id: 't1', type: 'base/text', class: 'text', children: [{ text: 'The harbour' }] }],
  status: 'draft'
})
if (!made.ok) {
  console.warn(made.code, made.reason)
}
```

It answers rather than throws: `{ ok: true, seq, incarnation }`, or `{ ok: false, code, reason }`.
Only storage that fails throws.

- `exists`: the document is there, or was deleted. Ids are permanent: a document keeps its
  namespace and id for good, its history names it by them, and a deleted one's id is never
  used again.
- `invalid`: the JSON does not fit the type (a value of the wrong kind, a required one
  missing, a key the type does not have), the type is unknown, or a namespace or id is not
  allowed. They are letters, digits, `_`, `.`, `:` or `-`, 1 to 128 of them: enough for UUIDs,
  prefixed ids and slugs, and safe in any key a host builds from them. A client opening one
  is refused too.
- `not-allowed`: the actor is one the server keeps for itself.

`{ ifAbsent: true }` makes a create safe to try again, after a timeout say: a document already
there of the same type answers `{ ok: true, existed: true, seq, incarnation }`. A deleted one is
still `exists`. `{ actor }` is who made it; otherwise the system.

`server.create` is code in this process, trusted. To make a document as someone, use the
server as them, `server.as(auth).create(...)`, as an `rpc` handler or a service would, or
`client.create` from a client, which does the same over the socket. Then:

- outside their namespaces, or where `authorize` (asked with the type being made) gives them
  no roles, the answer is `not-found`;
- the type's policy decides, as it would for a write that makes all of it from nothing:
  `content` holds nothing yet, `next` is the new content, and `paths` every field it fills,
  nested ones and list items included. Without a policy, editors and owners may. A policy
  that lets writers make drafts but only editors publish refuses a writer's published one,
  `not-allowed`;
- they are named as who made it, in the register and the first history entry. A service
  making a document for a person gives `{ onBehalfOf: person }`: both are named, and the
  person's roles are the ones asked for. Only a service may.

```ts
const made = await client.create('team-1', id, 'example/article', { status: 'draft' }, {
  ifAbsent: true, timeout: 10_000
})
```

The type is stored with the document, and loading looks its definition up by that name: a
server must have the type of every document it serves.

## Roles, capabilities and policies

Roles are yours: `authorize` returns them. The server turns them into **capabilities**, what
a connection may do in a document, and sends them to the client:

| Capability | Values |
|---|---|
| `read`, `write` | Whether the content may be read and changed |
| `records` | The record kinds that may be appended |
| `comments` | `none`; `own`, open threads, reply, and edit, delete and resolve one's own; `all`, also resolve and delete anyone's |
| `suggestions` | `none`, only see them; `own`, suggest, and edit and withdraw one's own; `all`, also accept and reject anyone's |
| `versions` | For a type with history: `read`; `create`, also save versions; `restore`, also restore them |

Without a policy, the roles mean:

| Role | Content | Comments | Suggestions | Versions |
|---|---|---|---|---|
| any role, e.g. `reader` | read | none | none | read |
| `commenter` | read | own | none | read |
| `suggester` | read | own | own | read |
| `editor` | write, every record kind | all | all | create |
| `owner` | write, every record kind | all | all | restore |

### The policy

A type's policy decides with what the document holds. It is a pure, synchronous function from
a context to capabilities:

```ts
import type { ServerType } from '@dotvoid/y-quorum'

export const planType: ServerType = {
  ...plan,
  policy: ({ actor, roles, content, next, paths }) => {
    const editor = roles.includes('editor') || roles.includes('owner')
    // Judged on the content before the write: the write that publishes is allowed
    const published = content.get('status') === 'published'
    // Only an owner publishes
    const publishing = !published && next?.get('status') === 'published'
    // Agents change the tasks, nothing else
    const agent = actor.principal.kind === 'agent'
    const tasksOnly = (paths ?? []).every((path) => path[0] === 'tasks')
    const owner = roles.includes('owner')
    return {
      read: roles.length > 0,
      write: editor && !published && (!publishing || owner) && (!agent || tasksOnly),
      records: editor ? ['status.changed'] : []
    }
  }
}
```

Give the server `planType` rather than `plan`. `defineType` makes the definition client and
server share; the policy is the server's alone.

- **`actor`** is who acts: `principal`, and for an agent working through a person's connection,
  `onBehalfOf`, `run` and `model` (as the agent claims it, never verified). Every question
  about an agent's rights carries it, comments and suggestions too. When the server asks what
  a connection may do in general, `actor` is the connection's principal alone.
- **`roles`** are the principal's, from `authorize`. For an agent working for a person, the
  person's.
- **`content`** is the document as it is, to read: `content.get('status')` gives the value at a
  dot path as JSON, such as `'meta.slug'` or `'tasks.#check.done'`, a list as an array and a
  text field as textbit's value. It has nothing to change the document with: a policy only
  decides.
- **`next`**, for a write, is the content as it would be after it. A rule such as "published
  documents are read-only" must judge `content`, or it would refuse the very write that
  publishes; a rule about the result, such as who may publish, judges `next`.
- **`paths`** are the paths the write changes, such as `['meta', 'slug']` or
  `['tasks', '#check', 'notes']`. Inside a text field the path ends at the field. A write
  always names at least one: a change the type has no place for is refused before the policy
  is asked. Without
  `paths` (and `next`) the server is asking what the connection may do in general, which is
  what the client is told.

The server asks the policy for every write to the content, with its paths, and only `write` in
the answer counts. **Whenever the content changes, it asks again for every open connection**,
and tells each client whose capabilities changed, from that log position on. A document that
becomes published is read-only for everyone at once, without your code calling anything; one
that someone may no longer read is closed for them, as a renewed token does.
`comments`, `suggestions` and `versions` follow the roles, as in the table, unless the policy
returns them, but `all` goes with `write`: on a document that became read-only, editors no
longer comment or decide suggestions, while commenters and suggesters keep `own`. A policy that
wants editors commenting on published documents returns `comments: 'all'` for them.

**A person's work is never thrown away.** When the policy does not allow a person's write, say
a field that is not theirs, or a document made read-only while they were offline, the write is
stored all the same, as theirs, and the server then undoes it where it is not allowed, as a
repair of its own: a plain value goes back to what it was, a change inside a text field, object
or list is undone, an added list item is removed. What the write did elsewhere stands. Both are
in the log and the history, so the work can be found and offered again, and nobody has to start
over: the client is told what was undone and gets the undoing as any change. This is for people
who have written in the document, whose client id is held for them; a reader's write, an
agent's and code's are refused instead, and an opening has at most 50 writes undone before its
next ones are refused.

Where the type has suggestions and the writer may suggest (`suggestions` not `'none'` in their
capabilities), what was undone is then theirs as a suggestion: the server writes it into the
fork, under a client id it holds for them, so it waits there for an editor to accept or reject,
like any of their suggestions. A policy that makes a published document read-only can give its
editors `suggestions: 'own'` for exactly this. The client is told with `suggested`.

### Agents' rights

An agent reaches a document in one of two ways:

- **With a connection of its own,** authenticated as a principal of kind `'agent'`.
  `authorize` gives it roles like anyone.
- **Through a person's connection,** its changes claimed as its own: an agent in the person's
  page, or the MCP module, which keeps a connection per person and agent. Its rights are the
  person's roles, which the policy can narrow by `actor.principal.kind`, as above. The history
  records the agent, for the person. `agents: false` from `authenticate` refuses every claim on
  that connection.

Reviewing what agents wrote (see [Review evidence](#review-evidence)) is a person's act: an
agent can never do it.

## What the write pipeline guarantees

Each document is held by one owner, which handles its writes one at a time, in order.

- **Every change has an actor.** The connection's principal, or an agent claiming to act for
  it where the connection allows agents. Awareness is stamped by the server too: nobody appears
  to others as someone else. An opening sends presence only for the client id it opened with,
  at most 64 KiB of it: nobody sets or clears anyone else's cursor.
- **The server's own names are its own.** It writes as `service:system` (documents created from
  code with no actor), `service:server` (history signatures), `service:y-quorum` (repairs) and
  `service:node:<id>` (nodes speaking to each other). A token `authenticate` turns into one of
  these is refused and reported to `onError`, and `create` and `transact` refuse them as actors.
  They are exported as `RESERVED_SERVICES`, with `isReserved(principal)`.
- **Client ids are owned.** New content is accepted only under Y.js client ids the writer
  holds. A client names its id when it opens a document; one that may write claims it then,
  and one that may only read has it checked. Ids are claimed by writes once they are accepted.
  An id another principal holds is refused, so nobody writes under someone else's.
- **Each layer is judged by its own rules.** A change to the content is judged by the policy on
  the paths it changes, a change to the comments by who wrote what, a change to the suggestions
  by the suggestion rights. A change reaching outside its layer is refused.
- **The content keeps its type's shape.** A change adding an attribute the type does not
  have, replacing or removing a text field, object or list, or touching what the type has no
  place for is refused as `invalid`, whoever sent it. The same holds in the suggestions.
- **Updates that arrive early are held.** An update that depends on one not here yet waits
  until it can be applied, up to 64 updates or 4 MiB per opening, after which they are refused
  with `conflict`. Only from who may write that layer: anyone else's is refused at once.
- **A person's write the policy does not allow is stored and undone,** as above; the client
  carries on.
- **Refused writes are handed back.** A reader's, an agent's, code's, or one the layer's own
  rules refuse, such as a comment in someone else's name. The client is told why, with a reason
  code, and gets the refused update back. It starts that layer again from the server's state under a new client
  id, because every later change of the old one would depend on what the server will never
  have, and hands the refused changes to the app.
- **Accepted writes** are appended to the log, applied, acknowledged with their log position
  and passed on to everyone with the document open; for a type with history, who wrote them is
  sent first, so views can name the author as the change arrives.
- **A write that could not be stored** is neither acknowledged nor refused: the storage failed,
  not the write, and may even have kept it, its answer lost. The document is let go, so it is
  read again from the log when next opened; everyone with it open is sent away to come back
  (1012), the error goes to `onError` (`during: 'append'`), and the client sends again what is
  still missing, to be judged afresh.
- **A client that stops reading** is let go of once 32 MiB wait to reach it (1013), and comes
  back for what it missed.
- **The history leaves nothing out.** An entry that could not be stored is kept and stored
  with the next, so the chain has no gap. A record once stored stands, even when its history
  entry fails after; that failure goes to `onError` (`during: 'history'`).
- **An update that changes nothing,** such as the deletions a reopening client sends again, is
  acknowledged and not stored. One with new items nobody sees, such as typing into a block
  someone deleted meanwhile, is stored, from whoever may write.

Reason codes are fixed strings in a fixed place, never message text: `not-allowed`,
`not-found`, `gone`, `over-limit`, `invalid`, `conflict`, `client-id-taken`, `unavailable`,
`unauthenticated`, `stale-protocol` and `principal-changed`.

### Repairs

Two people's changes can each be valid and still merge into a shape neither made: a block both
moved at once is there twice, as Y.js moves by copying; a list one person numbered while the
other added a bullet item holds both kinds; two people add the list item `check` at once. No
single write shows it, so refusing writes cannot prevent it. The server repairs instead, a
moment after (`repairAfter`, 100 ms by default), and only the server: two clients repairing the
same thing at once would duplicate or delete it.

- **Text fields** that people's writes touched are repaired by textbit's rules with
  `repairField` (see [Without a user interface](./headless.md#repairing-a-shared-document)),
  with the plugins the field names. Give the server the plugins your editors have, by the name
  each text field gives:

  ```ts
  import { Text, Bold, UnorderedList } from '@dotvoid/textbit-plugins/definitions'

  createServer({ types: [planType], storage, authenticate, plugins: {
    default: [Text(), Bold(), UnorderedList()],
    singleLine: [Text()]
  } })
  ```

  Without `plugins`, core's rules alone apply, and objects of plugins the server does not have
  are left as they are.
- **Plain values** of the wrong kind, such as a `oneOf` value the type does not list, go back to
  what they were before the write. A field that is not what the type says is written back from
  what it held.
- **List items** keep a key of their own, and nothing is deleted for it. An item a write gave
  another item's key, or took the key from, gets the key it had back. Two items added with
  one key at once keep both, the later as `check-2`, say. So does an item added without a key.

Only what the writes broke is repaired. A problem that was there before, such as a value
written before its field changed kind, is left as it is: change stored values on purpose,
with `transact`, when a type changes.

A repair is one change of the server's own, by `REPAIRER` (`service:y-quorum`), sent to
everyone like any other and in the history as its own entry, kind `repair`. It holds only what
it changed: where nothing needed putting right, nothing is written. Nobody is made the
author of a repair, and it is not counted as anyone's work to review. A field that keeps
needing repairs, from plugins whose rules never settle, is left alone after 20 repairs in a
minute.

**Agents and code are checked first instead.** A write by an agent, or by code in the server
process (`transact`), that adds a problem is refused with `invalid` before it applies: a value
the type does not allow, or an error by the plugins' rules in a text field it changed that the
field did not have before. They are told why and can try again; a person's typing is never
thrown away for its shape.

## Comments and suggestions

Comments and suggestions are layers beside the content, each a Y.Doc of its own.

**Comments** are threads anchored in a text field, by relative positions and by a quote in its
block. The server reads each change as threads before and after, whatever its bytes, and holds
everyone to their `comments` rights: a thread is opened and a comment written in one's own
name; nobody edits someone else's words; resolving or deleting anyone's takes `all`. A deleted
comment stays in its thread, emptied. `server.comments(namespace, id)` gives the threads,
oldest first.

**Suggestions** are a fork of the content, as Y.js 14 makes them: the content flows into it,
and what is suggested stays there until accepted. The server keeps the fork too and judges it:

- **Suggesting** takes `own` or `all`. The policy is not asked: a suggestion changes nothing
  until it is accepted, and accepting is judged by the policy.
- **Withdrawing** a suggestion, deleting what exists only in the fork, is its author's or an
  editor's to do.
- **Accepting** writes the suggester's own items into the content. It takes `all`, and the
  policy must allow the write. Items that claim to come from the fork but differ from it are
  refused.
- **Rejecting** writes them into the content already deleted, changing nothing anyone sees. It
  is the suggester's, or anyone's with `all`.
- **Typing through the suggestions view, not suggesting,** writes into the fork, then the same
  items into the content, as Y.js does. Content that is just what the same connection last
  wrote in the fork, by someone who may write, is their writing, not an accept. In the history
  the two go into one entry in the content.

Accepts and rejections are history entries of their own, naming who suggested what was
decided. How people review suggestions in the editor is in [Suggestions](./suggestions.md),
and the client's side in [the client guide](./y-quorum-client.md#suggestions).

> **Not yet:** comment events for hosts (webhooks) and mentions. Accepting one person's change
> can take a neighbouring person's along, as Y.js decides a whole contiguous run at once. There
> is one fork per document, not one per person.

## History

For a type with `history: true` the server keeps three things beside the log.

**Attributions** say who wrote and who deleted each piece of content, and when: Y.js 14's
content maps, one per layer, built by the server from the writes it accepts. They name actors
by key, `kind:id` such as `person:alice` or `agent:copy`, with the person an agent acted for
and its run. Clients get them with the document and with every change, and show them through
a renderer; see the client guide.

**The history** is a chain of entries. The owner folds the log's writes into entries, one
actor, connection, layer and run at a time, at most ten seconds each and cut at versions.
Accepts, rejections, restores, reviews, records and signatures are entries of their own. Each
entry's hash covers its fields, a hash of its change and the hash of the entry before, so
nothing in it can be changed, removed or reordered without breaking the chain.

**The register of people** holds who the keys are. The chain, like everything else stored,
names actors by key only, `person:alice`, never by name; names live in each document's
register, kept apart from it, so a person can be erased (see [Personal data](#personal-data)).
`server.people(namespace, id)` gives the register:

```ts
const people = await server.people('team-1', 'plan-1')
// { 'person:alice': { kind: 'person', id: 'alice', name: 'Alice' }, 'agent:copy': … }
```

### Exporting and checking

`server.exportHistory(namespace, id)` gives the history as JSON Lines, one entry per line, as
an async iterable: it reads the store a page at a time, so a long history is never held whole.
`verifyHistory` checks such an export with nothing but itself, as it reads it, or a file of it
as a string: every payload against its hash,
every entry against its hash and the one before, and that together the entries cover the log
without a gap. An entry whose payload was removed by retention is checked by the hash it kept.

```ts
import { verifyHistory } from '@dotvoid/y-quorum'

const verdict = await verifyHistory(server.exportHistory('team-1', 'plan-1'))
if (!verdict.ok) {
  console.error(`Entry ${verdict.seq}: ${verdict.reason}`)
}
```

An entry has `doc`, `seq`, the log positions it folds (`from`, `to`), `layer`, `at` and
`until`, `actor` (`by`, `onBehalfOf`, `run`, `model`, all keys or plain values), `connection`,
`kind` (`edit`, `accept`, `reject`, `restore`, `repair`, `review`, `record` or `signature`), `refs`
(such as the version a restore restored), the `payload` (the Y.js update, base64),
`payloadHash`, `prevHash` and `hash`.

### Signing

A hash chain shows that nothing was changed, unless whoever changed it rebuilt the whole chain.
With a signer, the server signs the history's head into the chain at every checkpoint, every
version and every export, so rewriting history takes the key, not only access to the store.
Retention never lets a signature go.

```ts
import { generateKeyPairSync, sign } from 'node:crypto'
import { createServer, memory, verifyHistory } from '@dotvoid/y-quorum'

const { privateKey, publicKey } = generateKeyPairSync('ed25519')

const server = createServer({
  types: [planType],
  storage: memory(),
  authenticate,
  signer: { keyId: 'history-2026', sign: (message) => sign(null, message, privateKey) }
})

const verdict = await verifyHistory(server.exportHistory('team-1', 'plan-1'), {
  keys: { 'history-2026': publicKey },
  requireSigned: true
})
// { ok: true, entries: 42, head: '…', signedThrough: 41 }
```

Keep the private key out of the store: in a key service, or at least another secret. Given
`keys`, `verifyHistory` checks every signature, and fails on one made with a key it was not
given. `signedThrough` is the last entry a checked signature vouches for.

Checking the signatures that are there is not enough: whoever has the store can take them all
out and rebuild the chain, and it holds together. `requireSigned` fails a history unless it
ends in a signature, so every entry in it is vouched for. What no export can show is that it
was cut short at an earlier signature. To catch that, keep each export's `head` somewhere the
store's owner cannot reach, and check that the next export still contains it.

### Versions and restoring

A version is the content at a log position. A document with history starts with one,
`Created`. A client saves one with `handle.save(label)`, which takes `versions: 'create'`:
the server waits until it holds everything that client had, then cuts the version at that
position, so a version never misses what the person had just typed. Saving again without a
change and without a label makes no new version.

`onSave` is called for every save, with the content as JSON at that position and the version
it made. That is the place to store or publish a copy of your own:

```ts
const server = createServer({
  types: [planType],
  storage: memory(),
  authenticate,
  rpc: {
    // A client calls it with client.rpc('publish', { namespace, id, seq }), seq being
    // the log position of what the person approved. `server` works as the caller.
    publish: async (args, { server }) => {
      const { namespace, id, seq } = args as { namespace: string, id: string, seq: number }
      return server.transact(namespace, id, (content) => {
        content.setAttr('status', 'published')
      }, { records: [{ kind: 'status.changed', data: { to: 'published' } }], ifSeq: seq })
    }
  },
  onSave: async ({ namespace, id, json, version }) => {
    await publishCopy(namespace, id, json, version?.label)
  }
})
```

For a type without history, a save makes no version and takes `write`: it waits until the
server has everything the client had, then calls `onSave`.

The client's `save()` resolves once `onSave` has. `onSave` runs beside the document, not in
its queue, so a slow one holds up no one else's writes. When it throws, the error goes to
`onError` (`during: 'onSave'`) and the client's `save()` rejects with `unavailable`; a version
it made is kept.

**Restoring** a version, which takes `versions: 'restore'`, is a new change in the restorer's
name, never a rewrite: what was inserted since is deleted and what was deleted since comes
back. The server first makes a version of the content as it was, `before-restore`, so a
restore can be undone by restoring that. The policy must allow the write.

**Time travel:** a client can ask for the content at any version or log position (see the
client guide). The server replays the log from the latest version before it, and keeps the
last few states asked for, so scrubbing back and forth replays nothing twice.

### Review evidence

What agents wrote is marked in the attributions. A person who may edit can mark it reviewed,
one run's or all of it as it is now, with `handle.review(run)` in the client. A review is an
explicit act in the history, never inferred from reading or editing nearby, and it does not
cover what agents write after it.

`server.unreviewed(namespace, id)` lists the text agents wrote that is still there and no person
has reviewed, by agent, person and run, oldest first. It is meant for a publishing gate:

```ts
const open = await server.unreviewed('team-1', 'plan-1')
if (open?.length) {
  // e.g. [{ agent: 'agent:copy', onBehalfOf: 'person:alice', run: 'r1', length: 212 }]
  blockPublishing(open)
}
```

> **Not yet:** reviewing a range rather than a run; an export as W3C PROV; scrubbing the
> comments in step with the content; filtering differences by person or run; erasing content
> from the history as a recorded redaction.

## Records

Records are what happened to a document, appended and never edited: status changes,
acknowledgements, an agent's use. They are not a CRDT: a client asks, the server checks and
appends, and everyone with the document open gets them. The type names the kinds it keeps, and
the policy's `records` says who may append which (without a policy, editors and owners may
append every kind). The server stamps each with its actor, by key (`actor`, and `onBehalfOf`
for an agent working for someone), and its time, and for a type with history puts it in the
chain.

```ts
await server.appendRecord('team-1', 'plan-1', importer, 'status.changed', { to: 'ready' })
```

A record from code is checked as a client's is: `authorize` gives the actor's roles (or those
of whom it acts for), the policy's `records` must allow the kind, and the type must keep it.
Otherwise `appendRecord` throws.

A record's `seq` counts the document's records. Its `logSeq` ties it to the content: the log
entry it was stored with, as `transact`'s records are, or for a record on its own, the log
position the document was at.

## Storage

A storage keeps each document's log, checkpoints, records, versions, history, register of
people and client id claims. Only the register holds names. `sqlite` comes from its own entry,
`@dotvoid/y-quorum/sqlite`: it loads Node's `node:sqlite`, which warns that it is experimental,
so a server that does not use it never does.

```ts
import { Pool } from 'pg'
import { PGlite } from '@electric-sql/pglite'
import { memory, postgres, s3 } from '@dotvoid/y-quorum'
import { sqlite } from '@dotvoid/y-quorum/sqlite'

const inMemory = memory()
const oneFile = sqlite('documents.sqlite')
const pool = new Pool({ connectionString: process.env.DATABASE_URL })
const shared = postgres(pool, { schema: 'y_quorum' })
const embedded = postgres(new PGlite('./documents'))
const withBlobs = s3(postgres(pool), bucket, { prefix: 'documents' })
```

- **`memory()`:** for tests and trying things out; gone when the process ends.
- **`sqlite(file)`:** one file, through Node's built-in `node:sqlite` (Node 22.13 or later).
  The default for one process; no other software needed.
- **`postgres(client, { schema, createTables })`:** node-postgres's `Pool` or PGlite, or
  anything with the same `query(text, params)`. Tables are made in `schema` (`y_quorum` by
  default) on first use. You own the client: the adapter never closes it, so several servers
  may share one. The tables carry a schema version, `POSTGRES_SCHEMA_VERSION`, and the adapter
  refuses tables of another. Where the application's role may not create tables, pass
  `createTables: false` and run the statements of `postgresSchema({ schema })` in your own
  migrations; the adapter then only checks the version.
- **`s3(inner, bucket, { prefix, inline, sweepEvery })`:** keeps the large blobs (checkpoint states, version
  states, attribution maps from `inline` bytes, 16 KiB by default) in object storage, and
  everything else in `inner`. `bucket` is three functions, `put`, `get` and `delete` by prefix;
  the adapter's source shows them written for `@aws-sdk/client-s3`, which works for S3 and for
  stores that speak its protocol. Turn on the bucket's versioning for as long as you keep
  backups of `inner`: restoring `inner` to an earlier time then still finds the objects it
  points at. Deleting a document deletes its objects by prefix; one that fails is deleted again
  from the stream's `deleted` changes, every `sweepEvery` (30 s), until it gets through, also
  after a restart, when `inner` keeps the stream and positions (`sqlite`, `postgres`). With
  versioning, deleted objects stay as earlier versions: a lifecycle rule that expires those
  after your backups' window is what makes a deletion, personal data's included, final.
- **Your own:** the `Storage` interface is small on purpose. Its `create` answers `exists` for
  a document there and `deleted` for one deleted, whose id `delete` keeps.

### Giving a host its documents as JSON

The documents live in the server's storage: their Y.js state, log and history. A host that
wants them as JSON as well, for listing, search, a feed of changes or its own API, wraps that
storage in `host`. The JSON is an export: the server never reads it back, and a document is
never made from it. To make a document from JSON, call `server.create`, which checks it against
the type.

The host is given the content and the comments, nothing else. Records and versions are not in
`HostDocument`: they are read from the log, as above, where each is stored with the change it
belongs to. A host need not build a way of its own to get them.

The JSON goes to the host a while after each change to the content or the comments
(`settleAfter`, 2 seconds by default) while the document is open, and when it is unloaded. The
same JSON is never given twice, so a document opened only to read costs the host nothing. A
slow host holds up no one's writes: the JSON is stored beside them, one store at a time. After
a crash, a document whose log went past what the host was given is given it when it is next
loaded.
Under steady writes it goes no later than five times that after the first of them. A store that
fails is reported to `onError` and given the document again, waiting longer each time, up to a
minute.

```ts
import { host } from '@dotvoid/y-quorum'
import { sqlite } from '@dotvoid/y-quorum/sqlite'

const storage = host({
  store: (namespace, id, document, { seq, incarnation }) =>
    saveToDatabase(namespace, id, document, { seq, incarnation }),
  delete: (namespace, id) => deleteFromDatabase(namespace, id)
}, { cache: sqlite('documents.sqlite') })
```

`cache` is where the documents are kept; it must be given. `store` is told where the JSON
stands: `seq`, the log position, and `incarnation`, made anew whenever the document is. With
more than one node, a node that has just lost a document may still store an older copy, so keep
both beside the JSON and store only what is newer: a higher `seq` in the same incarnation, or
another incarnation. `delete` is called by `server.delete`, after the documents are deleted. An
unload under way when a document is deleted stores first, and is deleted with the rest.

**When a change is stored.** A client's change is acknowledged, and `saved` fires, once it is
in the log of the server's storage, the `cache`. That decides what survives a crash, not the
JSON. Use `sqlite(path)` on one node, on a disk that lasts, and `postgres` on several. With
`memory()` a restart loses every document. The host's JSON follows the log, a `settleAfter`
behind.

### The log is the stream

Everything that happens to a document is a row the store writes in one transaction with it:
the document created, each log entry, each record, each version, and the document deleted. So
an event exists exactly when its change does, and nothing more needs writing to have one. Each
has an id that stays the same however often it is read:

| Row | Id | Carries |
|-----|----|---------|
| Created | `incarnation:created` | the type, when |
| Log entry | `incarnation:log:seq` | the layer, who, when, and `paths`: what it changed |
| Record | `incarnation:record:seq` | the kind, who, when, the data, and `logSeq` |
| Version | `incarnation:version:id` | the version's info, with its `seq` |
| Deleted | `incarnation:deleted` | when, by whom when given, and the history's last `head` |
| History entry | `incarnation:history:seq` | the entry without its payload: its hashes, who, when, what kind |

A log entry's `paths` are relative to its layer: in the content and the suggestions, paths of
the type's fields (`['title']`, `['items', '#a1']`); in the comments, a thread's id. Every write
has them, a person's, an agent's, code's and a repair's alike; an empty list means nothing
anyone sees changed. A reader given an entry without them takes it that anything may have
changed: older entries, and stores of your own that do not keep them.

Within a document, read it with `storage.log(namespace, id, from)`, and the records and
versions that `load` gives. Across documents, read it with `storage.changes(after, limit)`:

```ts
if (!storage.changes) {
  throw new Error('This store does not keep the order of its changes')
}
let cursor = await loadCursor() // undefined the first time
for (;;) {
  const { changes, next } = await storage.changes(cursor, 500)
  for (const change of changes) {
    await index(change) // by change.id, so seeing one twice does no harm
  }
  await saveCursor(next)
  cursor = next
  if (!changes.length) {
    await sleep(1000)
  }
}
```

Each change has its `id`, `kind`, `namespace`, `document` and `incarnation`, and what its kind
carries: `created` its type; `log` the entry without its update (who, when, the layer and
`paths`); `record` the record; `version` the version's info; `history` a history entry without
its payload, its hashes included, so heads can be kept and the chain checked outside the store;
`deleted` when, by whom and the last history `head`; `pruned` the log position pruned up to. A reader that meets `pruned` for a document it had not
read that far reads the document whole, `server.read`, rather than missing what went. `next`
is the cursor to keep, the same when nothing is new yet.

`sqlite` and `postgres` keep the order, and `memory` does for tests; `s3` and `host` pass it
on. SQLite has one writer at a time, so positions follow the order of commits. In Postgres,
transactions overlap, so a position is the transaction's id, then the kind of row and an order
within it, and only transactions older than the oldest one still open are read
(`tx < pg_snapshot_xmin(pg_current_snapshot())`). A row committed later never lands behind one
already read. A store of your own may leave `changes` out.

`storage.changes(after, limit, { namespace })` reads one namespace's changes only, in the same
order and with the same cursors, for a consumer per tenant.

`follow` does the loop above for you, keeping each consumer's position in the store, so a
consumer that stops, or a process that restarts, goes on where it was:

```ts
import { follow } from '@dotvoid/y-quorum'

const following = follow(storage, 'webhooks:team-1', async (changes) => {
  await deliver(changes) // by change.id: a batch may come twice, never out of order
}, { namespace: 'team-1' })
// ...
await following.stop()
```

A batch the handler throws on is handed over again, after a second and then longer, up to a
minute apart; its position is kept only once the handler returns. Delivering to the tenant,
signing what is sent and retrying are the host's: the server makes no requests of its own.
`storage.position(consumer)` says where a consumer is, for watching how far behind it is.

**One process follows a consumer at a time.** Run `follow` in every replica of your host:
one holds the consumer in the store and follows it, the others wait, and one of them takes
over, from the position kept, once the holder stops or has not renewed its hold for `hold`
milliseconds (15 s). `following.holding` says whether this process is the one, for
monitoring. A holder that paused past its hold finds its position no longer kept, and lets go.

**Woken, not polling.** A write through the store in the same process wakes its followers at
once. Writes from other processes are seen at the next look, every `idle` milliseconds (5 s),
or at once when `wake` says so. With Postgres, the store can send a notification after each
write, for followers elsewhere to listen to:

```ts
import { Client, Pool } from 'pg'
import { follow, postgres, postgresChannel } from '@dotvoid/y-quorum'

const connectionString = process.env.DATABASE_URL
const storage = postgres(new Pool({ connectionString }), { notify: true })
// LISTEN needs a connection of its own, not one from a pool in transaction mode
const listening = new Client({ connectionString })
await listening.connect()
await listening.query(`LISTEN "${postgresChannel()}"`)

follow(storage, 'search', async (changes) => {
  for (const change of changes) {
    await index(change)
  }
}, {
  wake: (wakeUp) => {
    listening.on('notification', wakeUp)
    return () => listening.off('notification', wakeUp)
  }
})
```

The notification is empty, says nothing of any tenant, and is sent after the write's own
transaction, never in it: a NOTIFY in a transaction takes a lock its whole database shares at
commit, which would line every write up behind every other. A notification lost, say while
the listener reconnects, costs only the wait until the next look. A follower reads its
position from the store once, and after a failure or a takeover; otherwise it keeps it.

### Retention

The log and the history keep every change, which grows. `server.prune(namespace, id, before)`
drops what is older than `before` (milliseconds since the epoch): the log's writes, and the
payloads of the history's entries. It keeps the latest checkpoint, the versions, and the
history's chain of hashes, which still verifies.

```ts
const DAY = 24 * 60 * 60 * 1000
await server.prune('team-1', 'plan-1', Date.now() - 90 * DAY)
```

Time travel then reaches the versions, and the time after `before`; asked for a moment in
between, the server says it is no longer kept rather than show it wrong. Who did what stays in
the chain and the register: retention limits the content, never the record of who acted.

### Deleting

`server.delete(namespace, id)` deletes a document everywhere it is kept: log, checkpoints,
versions, records, history, register and claims. Those who have it open are told it is `gone`.
`server.delete(namespace)` deletes a whole namespace. What stays is that each document was
deleted, when, and by whom when an actor is given (`server.delete(namespace, id, actor)`), and
nothing of its content: so its id is not used again. For a type with history, the last head of
its history stays too (its `seq` and `hash`), in the stream's `deleted` change: against a head
kept elsewhere, it proves which history was destroyed. With more than one node, the document's
lease ends first: the node holding it writes nothing more, and closes it as `gone` when it next
renews its lease.

### Personal data

Nothing stored names a person but the register. The log, records, versions, comments and the
history hold keys, `kind:id`, such as `person:alice`; the register holds each document's names
for them, from the principals `authenticate` returns and the names agents claim. Clients get
the register with the document and whenever it grows, as `handle.people`, and show names from
it. Choose ids that say nothing about the person, since they stay.

`server.erasePerson(key)` removes someone from every document's register. What they did stays,
named by key: their writes, records, comments and history entries are unchanged, and the chain
still verifies. Clients show the key from their next opening. A host that keeps JSON (see
[Giving a host its documents as JSON](#giving-a-host-its-documents-as-json)) is given comments with names, and erases its
own copy itself.

```ts
await server.erasePerson('person:alice')
```

Presence and awareness show others someone's kind and id, and what the `presence` option
gives, their name by default; nothing else of the principal leaves the server. To show keys
only:

```ts
createServer({ ...options, presence: () => ({}) })
```

Following a namespace's presence names only the documents the follower may read, as
`authorize` and the policy say: someone with a hidden document open is not shown to those it is
hidden from. A follower's roles are asked once per document, and again after
`server.reauthorize` or a new token.

With more than one node, a follower sees everyone in the namespace, whichever node holds their
documents: its own node asks the others holding the namespace's documents, over the follower's
own relays, so each filters for the follower as above, and merges what they answer. Nodes that
take documents of the namespace later are found within a few seconds.

## More than one node

One process serves many documents. For more, run several nodes on a shared store that keeps
leases (`postgres`, or `sqlite` for processes on one machine, or `s3` over either):

```ts
import { Pool } from 'pg'
import { createServer, postgres } from '@dotvoid/y-quorum'

const nodeSecret = process.env.NODE_SECRET
if (!nodeSecret) {
  throw new Error('NODE_SECRET is not set')
}

const server = createServer({
  types: [planType],
  storage: postgres(new Pool({ connectionString: process.env.DATABASE_URL })),
  authenticate,
  // This node, as the others reach it
  node: { id: process.env.HOSTNAME ?? 'node-1', address: `ws://${process.env.POD_IP}:1234` },
  nodeSecret,
  leaseTtl: 5_000
})
await server.listen(1234)
```

- **One node holds each document,** by a lease in the store. A lease is held while its node
  is alive: each node writes one heartbeat a round (every third of `leaseTtl`), however many
  documents it holds, and that keeps all its leases. The node that is asked for a document
  nobody alive holds takes it. A node that pauses and comes back before another took its
  documents keeps them, and its clients notice nothing. A node restarted under the same `id`
  is another instance of it, and takes its documents back at once.
- **Clients connect to any node.** A node asked for a document another holds passes its frames
  on to that node, over a connection that speaks for the client, signed with `nodeSecret`. No
  routing by document is needed at the load balancer, though it saves a hop. A signed token
  names the node that made it and the one it is for, which takes no other, and is good for 30
  seconds, for saying hello or renewing. The relay then lasts as long as the client's session
  (`expiresAt`), and renews with it. Keep the nodes' traffic on a private network, or use
  `wss`: give `nodeTls` a certificate authority of your own (`ca`), and a client certificate
  (`cert`, `key`) where the nodes ask for one.
- **Nodes link to each other** to pass on messages for documents (`server.send`). A link
  speaks for the node itself and may send nothing else: it opens, writes and calls nothing.
- **Every node needs the same `nodeSecret`,** and each a unique `id` and an `address` the
  others reach. Whoever has the secret can speak for any client of any tenant: keep it like
  the database's password, and a node that may have been taken over means a new secret. The node reads `address` when it takes a lease, so it may be filled in after
  `listen`. A node without `nodeSecret` will not start.
- **Its writes are fenced.** Every append to the log carries the lease's epoch, as do the
  writes beside it: history, versions, records and checkpoints. A store refuses one from a
  node whose lease has passed to another, so a node that lost a document, paused or cut off,
  writes nothing more of it and sends its clients away to reconnect. A lease that ran out is
  taken with a new epoch, even by the node that had it.
- **The log shows every change of hands.** Each entry keeps the epoch it was written under,
  and the node that passed it on when its client was on another (`context.via`). It also
  keeps how it enters the history (`context`), so a node taking over a document seals the
  writes the old one had not yet sealed exactly as that one would have.
- **Only on a store that fences.** A node needs a storage with leases that says it refuses
  stale writes, `fencing: true`: `sqlite`, `postgres` and `memory` do, and `s3` and `host` pass
  it on from what they wrap. A server given `node` with any other storage will not start. An
  adapter of your own takes `epoch` on every write (`undefined` on a single node), refuses an
  older one with a `StaleLease`, and then says `fencing: true`. It also keeps the nodes'
  heartbeats (`heartbeat`): see the `Storage` interface for what `lease` and `heartbeat` answer.
- **An acknowledgement is as durable as the database's commit.** With Postgres replicated
  asynchronously, a failover can lose writes clients saw saved, and move a lease's epoch back.
  Use synchronous replication, or a database that does not fail over to a replica behind.
- **A deleted document takes nothing more.** Deleting ends its lease with the next epoch, and
  the stores keep nothing written beside it afterwards: history, records, versions, claims.

When a node goes away:

- **Shut down with `server.close()`,** it is not ready from that moment, sends its clients
  away to reconnect elsewhere, and stores its documents several at a time, letting each go as
  soon as it is stored, for the next node asked to take at once. Its heartbeat goes on
  meanwhile, so no other node takes a document half stored. For a rolling deploy, let the load
  balancer see `/readyz` fail before the process is told to stop (in Kubernetes, a `preStop`
  sleep of a few seconds), and give it a grace period long enough to store what it holds.
- **Crashed or unreachable,** its documents move once its heartbeat is `leaseTtl` old (5
  seconds by default). Openings forwarded to it wait for that and are then served by the
  node that takes the document. Restarted under the same `id`, it takes them back at once.
- **Its clients reconnect,** to whichever node the load balancer gives them, and open their
  documents again. Changes not yet acknowledged are sent again; nothing a client typed is lost.
- **Cut off from its store** while its network lives, a node notices its heartbeat has not got
  through for `leaseTtl`: before another node takes its documents, it lets them go, so its
  clients reconnect elsewhere, refuses openings as `unavailable`, and is not ready. Once the
  store answers again, it is ready again. Give the database a statement timeout
  (`statement_timeout`, or the pool's `query_timeout`) below `leaseTtl`, so a stuck query
  fails rather than hangs.

`listen` answers two paths for load balancers and orchestrators, with a status and nothing
else: `/livez`, 200 while the process answers at all, never asking the store, so a database
that is away does not get every node restarted; and `/readyz`, 200 while the node takes
documents, 503 while it is closing or cut off from its store. With `attach`, serve
`server.health()`, `{ live, ready }`, on paths of your own.

Code in the server process (below) works on the node that holds the document. On another node,
`transact`, `read` and the rest throw, naming the node that holds it; `send` passes the message
on to the node holding the document.

### Tenants sharing a node

Every namespace is held to a quota on each node, counted in memory there:

```ts
createServer({
  ...options,
  // The same for everyone, or by namespace: a larger tenant, say
  quota: (namespace) => (namespace === 'big-customer' ? { documents: 4000 } : {})
})
```

- **`documents`** (a tenth of `maxDocuments`): documents one namespace has open on the node.
  Opening another is refused as `over-limit`. Documents nobody has open do not count.
- **`writesPerSecond`** (200): writes from all the namespace's connections. Past it, writes
  wait their turn, in order, and are acknowledged later; none is refused, as a refused write
  would be stored. Other namespaces are not held up.
- **`documentBytes`** (64 MiB): how large a document may grow, about, by what is stored. A
  write past it is refused as `over-limit`, and nothing of it is stored: the client gets it back.

A tenant spread over several nodes gets its quota on each. The per-connection limits
(`limits.open`, `limits.watch`) and `maxConnections` still apply.

### Watching a node

`server.stats()` tells what one node is doing, asking nothing of the store, so it is cheap to
call as often as a metrics scraper likes:

```ts
const { documents, connections, appends, namespaces } = server.stats()
// documents:   { loaded: 812, loading: 0 }
// connections: { open: 2310, fromNodes: 40, relays: 35 }
// appends:     { count: 91234, failed: 2, stale: 0, p50: 0.6, p99: 3.1 }  (milliseconds)
// namespaces:  [{ namespace: 'team-7', documents: 44, openings: 130 }, ...]  busiest first
```

Rising `appends.p99` is the store slowing down; `stale` counts writes refused because another
node took the document; `namespaces` shows a tenant taking more than its share of the node.
With more than one node, `heartbeat.age` is how long ago the last heartbeat that got through
was sent: nearing `leaseTtl`, the node is about to step down (`heartbeat.steppedDown`).


## Code in the server process

Code beside the server works on documents through the same rules as everyone, always as an
actor: there are no anonymous writes.

```ts
import * as Y from '@y/y'
import { addItem, type Actor, type ListField } from '@dotvoid/y-quorum'

const importer: Actor = { principal: { kind: 'service', id: 'importer', name: 'Importer' } }

const result = await server.transact('team-1', 'plan-1', importer, (content) => {
  content.setAttr('status', 'ready')
  const tasks = content.getAttr('tasks')
  if (tasks instanceof Y.Node) {
    addItem(tasks, plan.content.fields.tasks as ListField, { id: 'check', title: [], done: false })
  }
})
```

| Method | Does |
|---|---|
| `create(namespace, id, type, initial?, { actor?, ifAbsent? })` | Creates a document, filled from JSON checked against the type: `{ ok, seq, incarnation, existed? }`, or `{ ok: false, code, reason }` |
| `transact(namespace, id, actor, change, options?)` | Makes `change` on a copy of the content and sends it through the write pipeline, with the roles `authorize` gives the actor (or whom it acts for), and refused when it adds a problem (see [Repairs](#repairs)). Resolves to `{ ok: true, seq, records }` or `{ ok: false, code, reason }`. |
| `read(namespace, id)` | `{ json, seq, incarnation, updatedAt }`: the content as JSON at a log position, and when it last changed (milliseconds since the epoch), or nothing when there is no such document |
| `as(auth)` | The server as one caller, what `rpc` handlers get: `transact`, `read` and `appendRecord` within their namespaces and roles |
| `comments(namespace, id)` | The comment threads, oldest first |
| `appendRecord(namespace, id, actor, kind, data)` | Appends a record, see [Records](#records) |
| `send(namespace, id, message)` | Sends a message of yours to every client that has the document open, such as "saved by the publishing system" |
| `people(namespace, id)` | The register: names for the keys the document's stored entries use |
| `erasePerson(key)` | Removes someone from every document's register, see [Personal data](#personal-data) |
| `reauthorize(match?)` | Asks `authorize` again for open documents, see [Starting a server](#starting-a-server) |
| `disconnect(key)` | Closes a principal's connections, to sign them out |
| `unreviewed(namespace, id)` | What agents wrote that no person has reviewed |
| `exportHistory(namespace, id)` | The history as JSON Lines, an async iterable of lines: `for await (const line of …) out.write(line + '\n')` |
| `prune(namespace, id, before)` | Retention |
| `delete(namespace, id?, actor?)` | Deletes a document, or a namespace, everywhere it is kept: with `host`, the host's JSON too. Its id is never used again |
| `close()` | Closes connections, stores every loaded document and lets go of its leases |

`transact` suits plain fields, list items and structure. To edit text the way an editor does,
connect with the client from Node, with a token for a `service` principal, and bind a headless
textbit editor to the field (see the client guide): its changes are then repaired by textbit's
rules before they are sent.

`transact` is refused, with `not-found`, when `authorize` gives the actor nothing on the
document: code acts for someone, and that someone must be let in. Two options make workflow
safe:

- **`records`** that belong with the change, such as the record of a status change, are
  judged by what the actor may do before the change and stored with it in one append. Both
  are kept or neither is.
- **`ifSeq`** makes the change only when the document is still at that log position, say the
  one an approver saw (`read` and `saved` give it). Otherwise it is refused with `conflict`.

Typed functions clients call go in `rpc`, as in the `publish` example above. A handler gets the
arguments as the client sent them, to check, the caller's `principal` and `auth`, and `server`
as the caller: within the namespaces they may enter and the roles `authorize` gives them, so a
client naming another namespace gets nothing. What it returns, or the message of what it
throws, goes back to the client. Host code that must work across namespaces uses the server it
made.

> **Not yet:** hooks before a write or before awareness is passed on, and events for hosts
> (content changed, comments, suggestions, versions), with an outbox for webhooks. An HTTP API
> for writers in other processes; they use the client from Node today.

## Agents over MCP

`@dotvoid/y-quorum/mcp` lets agents work in y-quorum documents over the Model Context Protocol.
It is a module your HTTP server mounts, and a y-quorum client like any other: it works as the
person the agent acts for, every change claimed as the agent's, so the policy, the history and
review evidence apply to agents as to everyone. You supply who is calling and which documents
they may find; it supplies the tools. See
[Agents over MCP](./agents-mcp.md#agents-at-a-y-quorum-server).

## Next

- [y-quorum, the client](./y-quorum-client.md)
- [Suggestions](./suggestions.md)
- [Agents](./agents.md) and [Agents over MCP](./agents-mcp.md)
- [Collaboration](./collaboration.md)
- [What's new in 3.0](./whats-new-in-3.md) and [Upgrading from 2.x](./upgrading-from-2.md)
