# y-quorum, the client

`@dotvoid/y-quorum-client` connects a page, or a process in Node, to a
[y-quorum server](./y-quorum.md). One connection carries any number of documents: some open
in full, some only watched. The same document can be shown in several views of one page, all
editable, and the server sees one client. Textbit editors bind to a document's text fields.

```bash
npm install @dotvoid/y-quorum-client @dotvoid/textbit @y/y @y/protocols lib0 slate
```

`@dotvoid/y-quorum-client` is the client alone: at run time it needs Y.js, not Slate or
textbit, so a worker that sets plain fields stays small. The document model, the type
functions (`defineType`, `text`, `list` and so on, see
[Document types](./y-quorum.md#document-types)) and the helpers that read and write content
(`toJSON`, `addItem`, `resolvePath`) are in `@dotvoid/y-quorum-client/model`, which a module of
types can share between server and client. Their types, and the protocol's (`Principal`,
`Capabilities`, `ReasonCode`), come from the main entry too.
`@dotvoid/y-quorum-client/protocol` is the wire format, for the server: it is internal, and
changes without a major version.

## Connecting

```ts
import { createClient } from '@dotvoid/y-quorum-client'

const client = createClient({
  url: 'wss://documents.example.com',
  // Asked again at every connection
  token: () => fetchToken()
})

client.on('status', (status) => showOffline(status !== 'connected'))
const { principal, namespaces, limits } = await client.ready
```

- **`ready`** resolves when the server has welcomed the client: who it takes the client to be,
  the namespaces it may enter and the limits of the connection. It rejects when the first
  token is refused. A token the server could not check, its identity provider not answering,
  is not refused: the client tries again and `ready` waits. So does a server that cannot be
  reached: `ready` never rejects for that. Watch `status`, or race `ready` with a timer.
- **`status`** is `connecting`, `connected`, `disconnected`, `unauthenticated` or `closed`. A
  lost connection is tried again by itself, after a short wait that grows to ten seconds. The
  client pings the server and gives up on a connection that has been silent for a minute,
  rather than wait for the browser to notice. When the browser is back online, or the page is
  shown again after the computer slept, it connects at once, or checks the connection it has.
- **`unauthenticated`:** the token was refused after the client had been welcomed, e.g. it ran
  out while the laptop slept. With a token function the client asks it again, told that the
  last token was refused (`{ refused: true }`), and retries more slowly, up to a minute apart.
  Open documents and unsent changes are kept, and sent once a token is taken.
- **`closed`** is for good: after `client.close()`, when the server refuses a fixed token, or
  finds the client's protocol too old (the page should reload). Everything open is closed,
  with the reason, and changes never stored are handed back first as `rejected`.
- **One person per client.** The client is pinned to the principal of its first welcome. When
  a reconnect is welcomed as someone else, say another person signed in in another tab, the
  client closes with `principal-changed` (also as a `refused` event). Nothing open, unsent or
  asked for goes out as the new person, nor is handed back: make a new client for them.
- **Tokens.** `token` is a string or a function, asked at every connection; prefer a function.
  To renew a token on an open connection, without reconnecting, call `client.setToken(token)`.
  It must be for the same principal. A function given to `setToken` replaces the one asked; a
  string is sent now, and a function given before is still asked when reconnecting. The server
  asks for roles again: open documents may get new capabilities, or be closed when they may no
  longer be read.
- **`rpc(name, args)`** calls a function the host gave the server, and resolves with what it
  returns; `client.rpc<Result>(...)` says what that is. A call on its way when the connection is lost is rejected with `unavailable`: it may
  or may not have been carried out, and only the app can tell whether to try again.

Errors from the client are `QuorumError`s, with a `code`: the server's reason code, such as
`not-allowed`, `not-found` or `over-limit`.

Offline, or with the server down, `open`, `watch` and `rpc` wait until it answers. Each takes
`{ signal, timeout, offline }` to wait less:

```ts
const handle = await client.open('team-1', 'plan-1', { timeout: 10_000 })
const result = await client.rpc('lookup', { q }, { signal: controller.signal })
const row = await client.watch('team-1', 'plan-1', ['status'], { offline: 'reject' })
```

- **`timeout`** gives up after that many milliseconds, with `unavailable`.
- **`signal`** gives up when aborted, rejecting with the signal's reason.
- **`offline: 'reject'`** gives up at once while the connection is down, with `unavailable`.
  A client still making its first connection waits.

Giving up lets go of the handle it would have resolved with. An `rpc` given up on may still
run on the server. `ready` is a promise and takes none of these; race it with a timer.

## Opening a document

```ts
import * as Y from '@y/y'
import { toJSON } from '@dotvoid/y-quorum-client/model'
import { plan } from './types'

const handle = await client.open('team-1', 'plan-1')

handle.content.getAttr('status') // 'draft'
handle.content.setAttr('status', 'ready')
const title = handle.content.getAttr('title') // a text field: a Y.Node
console.log(title instanceof Y.Node, toJSON(handle.content, plan.content))

// `delta` comes for any change in the tree, typing in a text field included
const render = () => show(toJSON(handle.content, plan.content))
let content = handle.content
content.on('delta', render)
// A rebuilt content is a new tree: listen to it instead
handle.on('rebuilt', ({ layer }) => {
  if (layer === 'content') {
    content.off('delta', render)
    content = handle.content
    content.on('delta', render)
    render()
  }
})
handle.on('capabilities', (capabilities) => console.log(capabilities.write))
handle.on('closed', ({ code, reason }) => console.warn(code, reason))
```

`open` resolves once the document can be worked on: today, once the server's state is here.
With copies kept on the device (`local`, below), a document kept resolves from its copy at once,
offline too.
Either way, `handle.synced` says whether the document is in step with the server: connected,
the server's state here, and everything written here stored. It turns false offline, while a
change waits, and while a refused layer is rebuilt, and true again once caught up; the `synced`
event says when.

To tell the person where their work is, `handle.saving` gives one answer, and the `saving` event
says when it changes:

| `saving` | The work written here |
|----------|-----------------------|
| `saved` | is stored |
| `sending` | is on its way, and acknowledged once stored |
| `kept-here` | is kept on this device, with `local`, until the server takes it |
| `offline` | is kept in this page while there is no connection |
| `signed-out` | is kept here until the person signs in again (`setToken`) |
| `retrying` | waits for the server, which could not take it just now and is asked again |

Nothing written is let go in any of them. What the server refuses or undoes is told apart, by
`rejected` and `reverted`.

`open` rejects with `not-found` for a document that does not exist or that the person may not
see, and `not-allowed` where they may see it but not read it. When the server cannot open it
now, full or its storage away, the client asks again, waiting longer each time. A document the
server closes for good hands back what was never stored, as `rejected`, before `closed`.

`on` returns a function that stops listening, as `off` does: `const stop = handle.on('saved',
show)`, then `stop()`, in a React effect's cleanup say. The client and watch handles do the same.

- **`handle.content`** is the content's root `Y.Node`. Plain fields are its attributes, read
  with `getAttr` and set with `setAttr`; objects, lists and text fields are nodes held in
  attributes. `handle.doc` is the Y.Doc. `toJSON(node, schema)` gives the content as JSON.
- **`handle.capabilities`** is what this person may do here, as the server's policy decided:
  `read`, `write`, `records`, `comments`, `suggestions` and `versions`. When it changes, such
  as when someone publishes the document, `capabilities` is emitted.
- **`handle.type`** and **`handle.incarnation`**: the document's type, and which making of the
  document this is. A document wiped or made again has a new incarnation, and a client holding
  the old one starts again from the server rather than merge it in.
- **`closed`** is emitted when the server closes the document, such as when it is deleted
  (`gone`) or the person may no longer enter its namespace.

Lists are ordered by a position of their own, never moved. Add an item with all its fields
with `addItem`, read items in order with `itemsOf`, and move one by giving it a position
`between` two others:

```ts
import { addItem, between, itemsOf, POSITION, type ListField } from '@dotvoid/y-quorum-client/model'

const tasks = handle.content.getAttr('tasks')
const schema = plan.content.fields.tasks as ListField
if (tasks instanceof Y.Node) {
  addItem(tasks, schema, { id: 'photos', title: [], done: false })
  const items = itemsOf(tasks, schema)
  const first = items[0].getAttr(POSITION)
  items[items.length - 1].setAttr(POSITION, between(undefined, String(first)))
}
```

Never put a new, empty text field into an attribute of an existing node: text fields are
created with their parent, and two clients creating the same one at once would lose one's text.

## Watching and presence

A list of documents rarely needs them whole. **Watching** gives chosen fields as JSON, read
only, pushed when they change:

```ts
const rows = await Promise.all(['plan-1', 'plan-2', 'plan-3'].map(
  (id) => client.watch('team-1', id, ['status', 'meta.slug', 'title'])
))
rows.forEach((row, i) => {
  showRow(`plan-${i + 1}`, row.value)
  row.on('change', (value) => showRow(`plan-${i + 1}`, value))
})
```

Paths are dot paths; text fields come as textbit values. Where a list key holds a dot, give the
path as segments, `['images', '#a.jpg', 'caption']`: its value goes by the segments joined with
dots. Field names may hold neither a dot nor a leading `#`; `defineType` refuses them. Open the
document when someone starts editing in the list.

**Presence** in a namespace says who has which documents open, and what they are doing:

```ts
const stop = client.presence('team-1', (entries) => showWhoIsHere(entries))
// [{ principal, namespace: 'team-1', id: 'plan-1', mode: 'editing', visible: true }]
```

One connection follows at most 100 namespaces at once; past that, following another is
refused with `over-limit`.

A person with a document open is `reading` it until the app says otherwise:
`handle.setMode('editing')`, or `handle.setMode('reading', false)` when the page is hidden.
Watching does not count as presence.

Inside a document, `handle.awareness` carries cursors and selections, as with any Y.js
provider. The server stamps each state with who it belongs to, so nobody appears as someone
else: their kind, id and what the server's `presence` option shows, by default their name.
Presence entries carry the same.

A document's awareness starts with no local state, so a document open only to be listed or
read sends no presence. An editor's cursor sets it once bound. To set a field yourself, use
`setPresenceField(handle.awareness, field, value)` from `@dotvoid/textbit`, or `setLocalState`:
Y.js's `setLocalStateField` does nothing while there is no state.

## Many documents and many views

One connection holds as many documents as the server's limits allow (`limits.open` and
`limits.watch`, 500 and 2000 by default). Opening past them is refused with `over-limit`.

The same document opened twice in one page is opened once:

```ts
const row = await client.open('team-1', 'plan-1')
const editor = await client.open('team-1', 'plan-1')
row.doc === editor.doc // true: one Y.Doc, one opening
row.release()
editor.release() // closed after the grace period, once everything is stored
```

- **Every view binds to the same Y.Doc,** so each sees the others' changes at once, without a
  round trip. Each editor has its own origin, and so its own undo: undo in a list row does not
  undo typing in the full editor. Several editors on one text field are fine.
- **Each `open` gives a handle of its own,** with its own listeners, renderers and comments.
  Release each when its view goes.
- **Each view has its own mode.** Presence shows the document as `editing` while any view
  says so, and `visible` while any is; a view that never called `setMode` counts for neither.
  Releasing a view updates it. An `open` with `create` while the first `open` is still on its
  way creates the document all the same.
- **The views share one awareness,** as one person in one page has one caret: the cursor
  others see is that of the editor that last had focus. The others never move or clear it.
- **A released document stays open for a grace period,** two seconds by default (`grace` in
  `createClient`), so a list that renders again does not close and reopen it. It is closed
  only once every change and record made in it is stored. `client.close()` does not wait:
  use `close({ flush: true })`.

## Text fields and editors

A text field is a `Y.Node` holding textbit's blocks. Give it to `Textbit.Root` as `value`:

```tsx
import { useEffect, useMemo, useState } from 'react'
import * as Y from '@y/y'
import { Textbit } from '@dotvoid/textbit'
import { Text, Bold, Italic } from '@dotvoid/textbit-plugins'
import type { DocumentHandle } from '@dotvoid/y-quorum-client'

type Person = { name: string, color: string }

export const ArticleEditor = ({ handle, person }: { handle: DocumentHandle, person: Person }) => {
  const plugins = useMemo(() => [Text(), Bold(), Italic()], [])
  // After a refusal the content is another Y.Doc: bind to the new one
  const [generation, setGeneration] = useState(0)
  useEffect(() => {
    const rebuilt = ({ layer }: { layer: string }) => {
      if (layer === 'content') {
        setGeneration((n) => n + 1)
      }
    }
    handle.on('rebuilt', rebuilt)
    return () => handle.off('rebuilt', rebuilt)
  }, [handle])

  const body = handle.content.getAttr('body')
  if (!(body instanceof Y.Node)) {
    return null
  }
  return (
    <Textbit.Root
      key={generation}
      value={body}
      awareness={handle.awareness}
      cursor={{ data: person }}
      plugins={plugins}
      comments={handle.comments.field(['body'])}
      readOnly={!handle.capabilities.write}
    >
      <Textbit.Editable aria-label='Article' onFocus={() => handle.setMode('editing')} />
    </Textbit.Root>
  )
}
```

- **Use the plugins the field's type names.** `text({ plugins: 'singleLine' })` is a name your
  app maps to plugins: every editor of a field should have the same ones.
- **Loading never writes.** A shared editor does not repair or give ids to what it loads, only
  to what the person does, so reading a document never makes anyone its author.
- **Without React,** bind a headless editor. A text field inside a list item is found by path,
  the item named by its key:

```ts
import * as Y from '@y/y'
import { Transforms } from 'slate'
import { createTextbitEditor } from '@dotvoid/textbit/headless'
import { Text, Bold, Italic } from '@dotvoid/textbit-plugins/definitions'
import { resolvePath } from '@dotvoid/y-quorum-client/model'

const plugins = [Text(), Bold(), Italic()]
const notes = resolvePath(handle.content, plan.content, ['tasks', '#check', 'notes'])?.value
if (notes instanceof Y.Node) {
  const editor = createTextbitEditor({ plugins, shared: notes })
  Transforms.insertText(editor, 'Ask the harbour master. ', { at: { path: [0, 0], offset: 0 } })
}
```

`sharedOf(editor)?.release()` unbinds it. See [Without a user interface](./headless.md).

## Creating documents

```ts
const made = await client.create('team-1', 'article-9', 'example/article', {
  title: [{ id: 't', type: 'base/text', class: 'text', children: [{ text: 'Harbour' }] }],
  status: 'draft'
}, { ifAbsent: true })
if (!made.ok) {
  tell(made.code, made.reason)
}
```

The server makes it as this client's person: within their namespaces, with the roles
`authorize` gives them, where the type's policy lets them write it as it would be. It answers
rather than throws: `{ ok: true, seq, incarnation }`, or `{ ok: false, code, reason }` with
`exists`, `invalid`, `not-allowed` or `not-found`. It rejects only when the server could not
be asked; `signal` and `timeout` work as for `open`. A create given up on may have been made
all the same: with `ifAbsent`, asking again is safe, and a document of the type already there
answers `existed: true`. Then open it as any other.

To make it and start editing in one round trip, open it with `create`:

```ts
const handle = await client.open('team-1', 'article-9', {
  create: { type: 'example/article', initial: { status: 'draft' } }
})
```

It is made first when there is none, as `create` with `ifAbsent` makes it, and opened; one
already there of the type is opened as it is. A refusal rejects the open with its code, and
`conflict` for a document of another type or one deleted.

## Records and messages

```ts
handle.appendRecord('status.changed', { from: 'draft', to: 'ready' })
showLog(handle.records) // [{ seq, logSeq, kind, at, actor: 'person:alice', onBehalfOf, data }]
handle.on('records', (added) => showLog(added))
handle.on('message', (message) => console.log('from the host', message))
```

`appendRecord` asks the server, which checks the kind against `capabilities.records`, stamps
the actor and time, and sends the record to everyone with the document open, the sender too.
A refused record is emitted as `rejected`, with `record` set. A record sent again after a
lost acknowledgement carries the id it was first sent with, and the server stores it once:
the id is stored with the record (`record.id`), so this holds across restarts and nodes too.
`message` is what the host sends with `server.send`.

A record that approves or signs off on the content should name the content it concerns.
Store what was written, then give the log position the handle has:

```ts
await handle.flush()
handle.appendRecord('status.changed', { to: 'approved' }, { ifSeq: handle.log })
```

The server stores it only while the document is still at that position, and its `logSeq`
then names exactly the content approved. If someone wrote in between, it is refused with
`conflict`, as `rejected` with `record` set: show the person what changed, and let them
approve again.

## Comments

For a type with comments, `handle.comments` reads and writes the threads. For a type without,
it throws; `handle.layers` says which of `comments` and `suggestions` the type has.
`handle.commentsDoc` and `handle.suggestionsDoc` exist for every type, empty where it has no
such layer, and the server refuses what is written there.

```ts
const stop = handle.comments.subscribe((threads) => show(threads))
handle.comments.rights // 'none', 'own' or 'all'
const thread = handle.comments.threads[0]
if (thread) {
  handle.comments.reply(thread.id, 'Agreed.')
  handle.comments.resolve(thread.id)
}
stop()
```

`create(anchor, body)`, `reply`, `edit`, `remove` and `resolve` write in the name of whoever is
logged in; the server holds them to their rights. Comments keep their authors by key; a
thread's `author`, and a comment's, is named from `handle.people`, or by id for someone the
server's register no longer has. `handle.comments.field(path)` is the comments
of one text field, for its editor: give it to `Textbit.Root` as `comments`, and the editor
anchors new threads in the selection and highlights what is commented on. See
[Comments](./the-editor.md#comments).

## Suggestions

For a type with suggestions, `handle.suggestionsDoc` is the fork of the content they are made
in, and `handle.suggestionsRenderer()` shows the difference between the two, with who suggested
what. Bind the editor to the fork's field through it:

```tsx
import * as Y from '@y/y'
import { Text, Bold, Italic } from '@dotvoid/textbit-plugins'
import type { DocumentHandle } from '@dotvoid/y-quorum-client'

type Props = { handle: DocumentHandle, suggesting: boolean }

export const SuggestingEditor = ({ handle, suggesting }: Props) => {
  const plugins = useMemo(() => [Text(), Bold(), Italic()], [])
  const [generation, setGeneration] = useState(0)
  useEffect(() => {
    const rebuilt = ({ layer }: { layer: string }) => {
      if (layer !== 'comments') {
        setGeneration((n) => n + 1)
      }
    }
    handle.on('rebuilt', rebuilt)
    return () => handle.off('rebuilt', rebuilt)
  }, [handle])
  // Made in an effect and destroyed in its cleanup: one left alive keeps
  // passing typing in the fork on to the text
  const [shown, setShown] = useState<{ generation: number, renderer: Y.DiffRenderer }>()
  useEffect(() => {
    const made = handle.suggestionsRenderer({ suggesting: false })
    setShown({ generation, renderer: made })
    return () => made.destroy()
  }, [handle, generation])
  const renderer = shown?.generation === generation ? shown.renderer : undefined
  useEffect(() => {
    if (renderer) {
      renderer.suggestionMode = suggesting
    }
  }, [renderer, suggesting])

  const body = handle.suggestionsDoc.get('content').getAttr('body')
  if (!renderer || !(body instanceof Y.Node)) {
    return null
  }
  return (
    <Textbit.Root
      key={generation}
      value={body}
      renderer={renderer}
      awareness={handle.awareness}
      plugins={plugins}
    >
      <Textbit.Editable aria-label='Article' />
      <Textbit.Suggestions aria-label='Suggestions' people={handle.people} />
    </Textbit.Root>
  )
}
```

- **`suggesting`** (`renderer.suggestionMode`) decides where typing goes: into the fork, as a
  suggestion, or into the text, with others' suggestions shown around it. It may change at any
  time. `suggestionsRenderer({ origins })` limits what goes into the text to the transactions
  of the origins given, for several editors on one fork.
- **Accepting and rejecting** is `Textbit.Suggestions`, or `useSuggestions()` for a list of
  your own. Accepting takes `suggestions: 'all'`; withdrawing one's own takes `own`. The server
  checks both. See [Suggestions](./suggestions.md).
- **Destroy a renderer** when its view goes. When the content or the fork is rebuilt after a
  refusal, the client destroys the renderers bound to them: make a new one on `rebuilt`.

**Taking back an agent's work.** For a type with history and suggestions,
`handle.suggestRevert({ run, by, since })` puts the inverse of what a run, an actor (by key) or
a stretch of time changed into the fork, for a person to accept or reject. Nothing in the text
changes until someone accepts. It returns whether the fork changed: `false` when there was
nothing to take back, or it is suggested already.

```ts
handle.suggestRevert({ run: 'r1' })
handle.suggestRevert({ by: 'agent:copy', since: Date.now() - 60 * 60 * 1000 })
```

## Who wrote what

For a type with history, the server tells the client who wrote and deleted each piece of
content. `handle.attributionsRenderer()` shows it: give it to `Textbit.Root` as `renderer`, with
the content's field as `value`, and each piece of text carries `_by` and `_at`, its leaf
`data-tb-by`. With `{ withDeleted: true }` deleted text shows too.

```ts
const renderer = handle.attributionsRenderer() // to Textbit.Root as renderer
handle.people // { 'person:alice': { kind: 'person', id: 'alice', name: 'Alice' }, … }
handle.on('attributions', ({ layer }) => console.log('attributed', layer))
renderer.destroy()
```

`handle.people` names the keys that records, versions, comments and attributions use, for
showing who, and `people` tells of names added; `handle.attributions()` is the raw Y.js
content map of a layer.

**Review evidence.** What agents wrote and no person has reviewed is listed by
`handle.unreviewed()`, by agent, person and run. A person who may edit marks it reviewed with
`handle.review(run)`, one run's, or without a run, all of it as it is now. It is an act of its
own in the history.

```ts
const open = await handle.unreviewed() // [{ agent, onBehalfOf, run, length }]
if (open.length) {
  await handle.review('r1')
}
```

## Versions and comparing

For a type with history:

```ts
const log = await handle.save('Sent for review')
const latest = handle.versions[handle.versions.length - 1] // { id, seq, at, by: 'person:alice', label, kind }
handle.on('versions', (made) => console.log(made.map((version) => version.label)))

// The content at a version, or at any log position, read only
const then = await handle.version(latest.id)
const earlier = await handle.version(Math.max(0, log - 50))

// What changed since a version, and who changed it
const { content, renderer } = await handle.compare(latest.id)
show(content.getAttr('body'), renderer)

if (handle.capabilities.versions === 'restore') {
  await handle.restore(latest.id)
}
```

- **`save(label)`** makes a version holding everything this client has, and resolves with its
  log position. It takes `versions: 'create'`.
- **`versions`** are the document's versions, oldest first: `created`, `saved`, or
  `before-restore`, the one the server makes before every restore.
- **`version(at)`** is the content at a version, by its id, or at a log position, as a Y.Doc
  of its own: to show, never to edit. `handle.log` is the latest log position the client
  knows, so a slider can go from 0 to it. The Y.Doc is the app's: `destroy()` it when it is
  no longer shown.
- **`compare(from, to?)`** is the difference between a version or log position and a later
  one, or the content as it is now: show the `content`'s fields through `renderer`, read only.
  Both sides are copies, so it holds still while others type. Destroy both when done:
  `renderer.destroy()` and `doc.destroy()`.
- **`restore(id)`** brings a version back as a new change in this person's name. It takes
  `versions: 'restore'`.

## Saving

Changes are sent as they are made, and stored by the server as they arrive. There is nothing to
save for them to reach others. What the client tracks:

```ts
handle.on('unsaved', () => showSpinner())
handle.on('saved', ({ log }) => console.log('stored up to', log))
window.addEventListener('beforeunload', (event) => {
  if (client.hasUnsavedChanges) {
    event.preventDefault()
  }
})

// Before going on: everything so far is stored, or this rejects
await handle.flush()
```

- **`hasUnsavedChanges`** is whether some change or record has not been acknowledged yet.
  After a rejection it is false although nothing was stored: the refused changes were handed
  back with `rejected`, and are the app's to keep.
  `unsaved` is emitted when one is made where all was stored, and `saved` when everything is.
- **`flush()`** resolves once everything this client wrote or recorded so far is stored, with
  the log position. It rejects when the server refuses some of it, or the document closes,
  where waiting for `saved` would wait for good. It makes no version.
- **The client** says it for every document, released ones included: `client.hasUnsavedChanges`
  and `client.unsaved()`. A released document is kept open until what it has is stored, so the
  page's guard is the client's, not the handles'.
- **`client.close({ flush: true })`** waits for every document's changes to be stored, refused
  or closed, at most `timeout` milliseconds when given, before closing. Plain `close()` closes
  at once and hands back what was not stored as `rejected`.
- **Offline,** changes are kept and sent when the connection is back, in one update; with
  `local`, on the device, through a reload too.
- **`save()`** is for a moment that must hold everything the person has, before publishing for
  instance: it resolves once the server holds all of it. For a type with history it makes a
  version and takes `versions: 'create'`; without, it calls the host's `onSave` and takes
  `write`.

## Kept on the device

With `local`, the client keeps a copy of each document it opens on the device, in IndexedDB,
and every change written here until the server has stored it:

```ts
import { createClient, indexedDb } from '@dotvoid/y-quorum-client'

const client = createClient({
  url, token,
  local: indexedDb(),       // unused copies go after 30 days, and beyond 200 MiB
  person: 'person:alice'    // whose copies, before the server says
})
```

- **Work survives the page.** A reload, a crash or a browser restart: what was written and not
  yet stored is there when the document is opened again, and is sent once the server is
  reachable. `handle.saving` is `kept-here` meanwhile, on the device but not on the server.
- **A document kept opens at once,** offline too, and `synced` turns true once the server is
  caught up. One never kept waits for the server, as before.
- **Each person's own.** One database per person; `person` says whose before the first
  WELCOME, and a token for someone else is refused as `principal-changed`. On signing out,
  `client.forget()` deletes everything kept for them.
- **Tabs share it.** Each tab writes with its own client id and keeps its own unsent work; a
  copy kept by one tab merges with another's. Nothing is passed between tabs that the server
  has not judged.
- **What may no longer be kept goes.** A document deleted, replaced, or no longer the person's
  to read is let go of on the device. What they wrote themselves and never got stored stays,
  and nothing else of the document:

```ts
for (const work of await client.handedBack()) {
  // why: 'deleted' | 'not-found' | 'no-access' | 'replaced' | 'refused'
  // written: [{ path: ['body'], text: 'Late addition about the harbour.' }]
  // Say plainly that the document itself is gone, and why; once the person
  // has copied it out or started anew, let it go
  await showUnsavedWork(work)
  await client.letGo(work)
}
```

  A refused change is kept the same way, besides `rejected`. `written` is the text and values
  they put in, by field, without what was around them.
- **The browser decides in the end.** IndexedDB lives in the site's storage, which the browser
  may clear under pressure, and Safari after weeks without a visit. Ask to keep it with
  `navigator.storage.persist()` where that matters. A write that fails is told as
  `local-error`, and `saving` then stays `offline`.

## Rejections and rebuilds

A change the policy does not allow, from someone who writes in the document, is stored and then
undone by the server: a field that is not theirs, or a document that became read-only while
they were offline. Nothing is rebuilt; the undoing arrives as any change does, and `reverted`
says what was undone, with the change as it was made, which the history keeps too:

```ts
handle.on('reverted', ({ reason, paths, updates, suggested }) => {
  tell(`${paths.map((path) => path.join('.')).join(', ')}: ${reason}`)
  if (!suggested) {
    keepForLater(updates)
  }
})
```

With `suggested`, the server has already made what it undid the writer's suggestion, in a type
with suggestions and for someone who may suggest: it waits in the fork for an editor, and the
app has nothing to keep.

The server refuses a change outright when it comes from a reader, breaks the layer's own rules,
such as a comment in someone else's name, or comes from an agent, which is told why and tries
again. The client then gets the refused changes back, and starts that layer again from the
server's state.

```ts
handle.on('rejected', ({ code, reason, layer, updates, previous, record }) => {
  if (record) {
    tell(`Could not record ${record.kind}: ${reason}`)
  } else {
    // The refused changes, and every change of the layer after them; `previous`
    // is the layer as it was with them, to read them from
    keepForLater(layer, updates, previous)
    tell(code === 'not-allowed' ? 'The document is read-only now' : reason)
  }
  setReadOnly(true) // handle.rebuilding until `rebuilt`
})
handle.on('rebuilt', ({ layer, typed }) => {
  // 'content': bind editors and presence to handle.doc and handle.awareness again;
  // 'suggestions': make a new suggestionsRenderer; 'comments': nothing to do.
  // `typed`: what was written into the old Y.Doc meanwhile, never sent
  setReadOnly(false)
})
```

- **Why a rebuild.** Once a change is refused, every later change of the same Y.js client
  depends on it and could never be stored. So the client starts the refused layer again under a
  new client id, and opens the document again. The other layers' changes stand.
- **`rejected`** comes first, with the reason code, the `layer` and `updates`: the refused Y.js
  update and every unacknowledged one of that layer after it, for the app to keep, show, or
  offer again. `previous` holds each rebuilt layer as it was, a copy nothing changes, and
  `dropped` the changes of other layers thrown away with it: the unsent suggestions when the
  content is rebuilt, since the fork follows the content. For a refused record, `updates` is
  empty, `layer` absent and `record` says which.
- **Until `rebuilt`, the old Y.Doc stays.** The new one is built aside, so the handle never
  shows an empty document. `handle.rebuilding` is true meanwhile, and what is written into the
  old Y.Doc is not sent: an editor should go read-only. It comes with `rebuilt` as `typed`.
- **`rebuilt`** follows once the layer is in step again, with its new Y.Doc. For the content,
  `handle.doc`, `handle.content` and `handle.awareness` are new: bind editors to them again,
  such as with a `key`, as in the examples above. For the fork, the old renderer is destroyed.
  `handle.comments` follows by itself.
- **A replaced document** (a new incarnation, after a wipe or reseed) is rebuilt the same way,
  with `gone`, and any changes the client still held handed back.

> **Not yet:** the paths a refusal names, and a helper writing back what is still allowed;
> today `previous` and the updates are Y.js, which apply only to the content they were made in.

## Agents working through a person's connection

An agent in the person's page, or one running beside it, can work through the person's
connection. Its changes are then recorded as the agent's, for the person, with the run and model
it gives:

```ts
import * as Y from '@y/y'
import { createTextbitEditor } from '@dotvoid/textbit/headless'
import { Text, Bold, Italic } from '@dotvoid/textbit-plugins/definitions'
import { createDocumentAgent, createAgentTools } from '@dotvoid/textbit-agent'

// The plugins of the person's editors, without their views
const plugins = [Text(), Bold(), Italic()]
const claim = { agent: 'copy', name: 'Copy editor', run: crypto.randomUUID() }
const origin = handle.claimOrigin(claim)

const body = handle.content.getAttr('body')
if (body instanceof Y.Node) {
  // Everything this editor writes is sent as the agent's, for the person
  const editor = createTextbitEditor({ plugins, shared: body, origin })
  const tools = createAgentTools(createDocumentAgent(editor, { plugins }))
}
handle.comments.reply(threadId, 'Fixed the dates.', claim)
handle.appendRecord('status.changed', { to: 'ready' }, { claim })
```

- **`claimOrigin(claim)`** gives an origin. Every transaction made with it is sent in frames of
  its own, carrying the claim, so the agent's changes are never mixed with the person's. An
  editor of the person's can make some changes as the agent with
  `sharedOf(editor)?.withOrigin(origin, change)`.
- **The claim** is `agent` (an id), and optionally `name`, `run` and `model`. The server takes
  the claim only where the person's token allows agents, and gives the agent no more than the
  person's roles; the policy can narrow them further.
- **Comments and records** take the claim as their last argument.
- To suggest rather than edit, give the agent an editor bound to the fork's field, as in
  [Suggestions](./suggestions.md#from-an-agent).

An agent with a connection and a token of its own is simply a client whose principal is an
agent. To let agents in over MCP, see
[Agents over MCP](./agents-mcp.md#agents-at-a-y-quorum-server).

## React

`@dotvoid/y-quorum-client/react` opens and lets go of documents with the components that show
them. React is needed only for this entry; the client itself never imports it.

```tsx
import { QuorumProvider, useDocument, useField, useSaving } from '@dotvoid/y-quorum-client/react'

const App = () => <QuorumProvider client={client}><Article id='article-9' /></QuorumProvider>

const Article = ({ id }: { id: string }) => {
  const { handle, status, refusal, generation } = useDocument('team-1', id)
  const stage = useField(handle, 'status')    // kept current as anyone changes it
  const saving = useSaving(handle)            // 'saved', 'sending', 'kept-here', ...
  if (!handle) {
    return status === 'closed' ? <Gone why={refusal} /> : <Spinner />
  }
  // A rebuilt content is another Y.Doc: key the editor by the generation, so it binds again
  const body = handle.content.getAttr('body')
  return <Editor key={generation} field={body} stage={stage} saving={saving} />
}
```

- **`useDocument(namespace, id, { create })`** opens the document while the component shows
  it and releases it when it goes or the id changes; nothing is opened without an id.
  `generation` changes when the content or the suggestions are rebuilt.
- **`useField(handle, path)`** is a field's value, a text field, object, list or set as its
  node, re-rendering when it changes.
- **`useSaving`** and **`useSynced`** follow the handle's `saving` and `synced`.
- **`useWatch(namespace, id, paths)`** watches fields of a document without opening it, for
  lists.

## From Node

The client works the same in Node 22 or later, which has `WebSocket` built in. A service writing to
documents connects with a token for a `service` principal and binds headless editors to the
fields it edits, as above.

The client's own timers do not keep a process running: a worker that is done exits once its
connection closes. While changes wait to be stored, coming back after a lost connection does
keep it running. End with `await client.close({ flush: true })`.

## Limits

- **Without `local`, unsent changes live in memory.** A page closed before they are
  acknowledged loses them; `client.hasUnsavedChanges` says when that would happen. With it,
  see [Kept on the device](#kept-on-the-device).
- **Opening past the connection's limit is refused.** The client does not yet demote hidden or
  least recently used documents to watching to make room.
- **One fork per document:** everyone's suggestions are in one set.
- **Deciding a suggestion is not in the person's undo.** To go back on a decision, suggest the
  change again.

> **Not yet:** demoting documents from open to watching within the connection's budget.

## Next

- [y-quorum, the server](./y-quorum.md)
- [Suggestions](./suggestions.md)
- [The editor](./the-editor.md) and [Without a user interface](./headless.md)
- [Agents](./agents.md)
