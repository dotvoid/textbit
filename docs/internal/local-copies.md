# Local copies: a design for approval

What the client keeps on the device, so that nobody's work depends on the tab staying open.
Built in IndexedDB, behind a small interface of our own.

## What it must do

- Work written here and not yet stored survives a reload, a crash and a browser restart, and
  is sent when the document is open again.
- Work the server handed back (refused, or left without a document) survives too, until the
  app has dealt with it. Nobody's work is lost because a tab closed.
- A document with a copy opens at once, offline too; `synced` turns true once the server is
  caught up.
- One person never sees another person's copy, also on a shared computer.
- What is kept is let go when it may no longer be kept: another incarnation, `not-found`,
  `not-allowed`, sign-out; and when unused, within a budget.
- `handle.saving` tells "kept on this device" apart from "stored".
- Memory is released with the handle: the copy lives in IndexedDB, not in the page.

## Shape

```ts
const client = createClient({
  url, token,
  local: indexedDb({ budget: 200 * 1024 * 1024, unusedFor: 30 * DAY }),
  person: 'person:alice' // who the copies belong to, before WELCOME confirms it
})
```

`local` is opt-in. `LocalStore` is an interface as small as the server's `Storage`, so an app
can bring another (SQLite in OPFS, a test store); `indexedDb()` is the one included.

### Kept per person

One IndexedDB database per person, `y-quorum:<person key>`, with a schema version from the
start. A client opens only the database of the person it was given; WELCOME confirms the
person, and a mismatch closes the copies it opened from without sending anything.

Three stores in it:

- **copies,** one row per document: type, incarnation, the client ids it writes with, each
  layer's state as last written here, each layer's state vector as last acknowledged by the
  server, the log position known, when last used, its size.
- **unsent,** append-only rows: an update of a layer, or a record (with its id and `ifSeq`),
  in the order written, by the writer that wrote it. A row is written before the update is
  sent, so nothing is sent that is not kept.
- **handed back,** what the server refused or what has no document to go to: the updates or
  record, the reason, when. Listed by `client.handedBack()`, let go by the app.

### Keeping it small

When the server acknowledges, the acknowledged unsent rows go, and the copy's layer states are
written again, at most every few seconds and when the page hides. Nothing acknowledged is
appended for good; nothing unacknowledged is folded away.

Copies not used within `unusedFor`, or the least recently used beyond `budget`, are let go,
never one with unsent or handed-back rows. The app may ask the browser to keep the site's
storage (`navigator.storage.persist()`); without, the browser may clear it under pressure, and
Safari after weeks without a visit. The guide says so.

### Letting go

- **Another incarnation** at OPENED: the copy goes; its unsent work is handed back, as today.
- **`not-found` and `not-allowed`:** the copy goes; the person's own unsent work is handed back
  and kept as such. Only their own writes are kept, never the document.
- **Sign-out:** `client.forget()` deletes the person's database, the app having first listed
  what is handed back. A token for another person at WELCOME does not open the old one.

### More than one tab

Each document's copy has one owner at a time, by a Web Lock on the copy. The owner writes the
layer states. Every tab writes its own unsent rows, under its own client id, which needs no
lock, so a second tab on the same document keeps its work too. A tab that takes a copy over
finds rows of writers no longer there (their lock is free) and sends them: the server takes
them, as they are under client ids held by the same person. Tabs never pass each other changes
the server has not judged.

### Told apart

`handle.saving` becomes `kept-here` where it would be `offline`, once the unsent rows are
written: stored on the device, not yet on the server. Without `local` it stays `offline`. A
failed write to IndexedDB is reported with an event, and `saving` stays `offline`; an update
listener never throws.

## Decisions to take

1. **Own work after `not-allowed` or a deletion:** keep the person's own unsent writes as
   handed back until the app lets go (recommended, as nobody's work is lost), or let them go
   with the copy.
2. **A second tab on the same document:** writes as the first does, its unsent rows its own
   (recommended), or opens read-only while another tab owns the copy.
3. **Opt-in:** `local` given by the app (recommended), or on by default.
