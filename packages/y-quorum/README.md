# @dotvoid/y-quorum

A collaboration server for documents that people and agents write together, on Y.js 14.
Documents are typed trees of rich text fields, plain values and keyed lists, with comments,
suggestions and records beside them. The server judges every change by rules you give it, holds
agents to the rights of the person they act for, and keeps a history of who changed what, as a
hash chain that can be exported, checked and signed. What two people's valid changes break
between them it repairs, once, by textbit's rules.

One process and a SQLite file run everything. Postgres, object storage and more than one node
are there when you need them, and a host's own JSON store can be used from the start.

```bash
npm install @dotvoid/y-quorum @dotvoid/textbit @dotvoid/textbit-plugins @y/y @y/protocols lib0 slate
```

During the beta, install it with the `next` tag, and Y.js at the release candidate textbit is built against:

```bash
npm install @dotvoid/y-quorum@next @dotvoid/textbit@next @dotvoid/textbit-plugins@next @y/y@14.0.0-rc.30 @y/protocols@1.0.6-rc.1 lib0@^1.0.0-rc.36 slate
```

Node 22.13 or later.

## In short

```ts
import { createServer, defineType, object, text } from '@dotvoid/y-quorum'
import { sqlite } from '@dotvoid/y-quorum/sqlite'
import { Bold, Italic, Text } from '@dotvoid/textbit-plugins/definitions'

const note = defineType('example/note', {
  content: object({ title: text({ plugins: 'singleLine' }), body: text() }),
  comments: true,
  suggestions: true,
  history: true
})

const server = createServer({
  types: [note],
  storage: sqlite('documents.sqlite'),
  // Yours to decide: here, one fixed token
  authenticate: (token) => token === process.env.TOKEN
    ? { principal: { kind: 'person', id: 'alice', name: 'Alice' }, namespaces: ['demo'] }
    : null,
  // The plugins your editors have, by the name each text field gives
  plugins: { default: [Text(), Bold(), Italic()], singleLine: [Text()] }
})

await server.create('demo', 'note-1', 'example/note', {}, { ifAbsent: true })
await server.listen(1234)
```

## What is in it

- **Document types:** text fields, strings, numbers, dates, choices, sets, JSON values, objects
  and keyed lists, any of them `nullable`, with rules of your own as a Standard Schema (Zod,
  Valibot, ArkType). TypeScript infers the content from the type (`ContentOf`, `InitialOf`).
- **Rights:** roles and a policy of yours decide who may read, write, comment, suggest and
  create, field by field. Agents never get more than the person they act for.
- **Every write judged and kept:** a person's write the policy refuses is stored, undone, and
  offered back as their suggestion where they may suggest, so nothing they wrote is lost.
- **History:** who changed what, versions, restoring, review of agents' work, and a SHA-256
  chain that can be exported, checked and signed.
- **Storage:** memory, SQLite (`@dotvoid/y-quorum/sqlite`), Postgres, S3, or your own JSON
  store. The log can be read as one stream of changes (`storage.changes`) to feed search,
  exports and other systems.
- **More than one node,** each document held by one at a time under a lease.

Pages and services connect with
[`@dotvoid/y-quorum-client`](https://github.com/dotvoid/textbit/tree/main/packages/y-quorum-client),
and textbit editors bind to the document's text fields. `@dotvoid/y-quorum/mcp` lets agents
in over the Model Context Protocol.

## Documentation

- [y-quorum, the server](https://github.com/dotvoid/textbit/blob/main/docs/guides/y-quorum.md):
  types, policies, the write pipeline, history, storage, more than one node
- [y-quorum, the client](https://github.com/dotvoid/textbit/blob/main/docs/guides/y-quorum-client.md)
- [Suggestions](https://github.com/dotvoid/textbit/blob/main/docs/guides/suggestions.md)
- [Agents over MCP](https://github.com/dotvoid/textbit/blob/main/docs/guides/agents-mcp.md#agents-at-a-y-quorum-server)

## Licence

MIT
