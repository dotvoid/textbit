# Local copies

Built in November 2026, as below.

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
- **unsent,** append-only rows for what the copy cannot carry: records, and an agent's updates,
  whose claim must go with them. Everything else a person writes is in the copy, kept a few
  hundred milliseconds after they type, so a burst of typing is one write. The copy lists the
  client ids with work not yet stored, each from the clock its unsent work begins at.
- **handed back,** what the server refused or what has no document to go to: why, when, what
  the person wrote in a readable form, and the updates or record. Listed by
  `client.handedBack()`, let go by the app with `client.letGo()`.

### Keeping it small

The copy is the work: kept about 300 ms after the person writes, two seconds after the server's
changes, at once on opening, closing and when the page hides. A crash loses at most the last
fraction of a second of typing. When everything is stored, the tab's writers are taken off the
copy's list, and the rows of records and agents' updates go.

Copies not used within `unusedFor`, or the least recently used beyond `budget`, are let go,
never one with unsent or handed-back rows. The app may ask the browser to keep the site's
storage (`navigator.storage.persist()`); without, the browser may clear it under pressure, and
Safari after weeks without a visit. The guide says so.

### Letting go

- **Another incarnation** at OPENED: the copy goes; its unsent work is handed back, as today.
- **`not-found` and `not-allowed`:** the copy goes, and with it everything of the document.
  What stays is what the person wrote themselves and never got stored, in a form they can read,
  worked out from the copy before it goes:

  ```ts
  for (const work of await client.handedBack()) {
    // { namespace: 'news', id: 'a-1', type: 'example/article',
    //   why: 'deleted' | 'no-access' | 'replaced' | 'refused', at: 1764072000000,
    //   written: [{ path: ['body'], text: 'Late addition about the harbour.' }],
    //   updates: [...] }
  }
  ```

  `written` holds only the text and values the person put in themselves, by field: not the
  paragraph around it, nor anyone else's. A deleted document stays deleted, and a document they
  may no longer read is not kept by the back door. The app shows it as theirs, says plainly
  that the document itself is gone and why, and lets them copy it out or start a new document
  from it (`client.create`, K4). `client.letGo(work)` removes it once they are done.
- **Sign-out:** `client.forget()` deletes the person's database, the app having first listed
  what is handed back. A token for another person at WELCOME does not open the old one.

### More than one tab

No tab owns a copy, and none needs a lock. Every tab writes with a client id of its own, and
writes its own unsent rows. Every write of a copy merges, in one IndexedDB transaction, with
the copy kept, so no tab overwrites another's work. A tab that opens a document takes in the
copy and every unsent row, its own and those of tabs gone since, and the OPEN sends what the
server lacks: the server takes them, as they are under client ids held by the same person. A
tab that has had everything stored lets go of the rows it wrote or took in. Tabs never pass
each other changes the server has not judged.

A merge never takes anything away, so after the server refused what a copy held (a rebuild,
another incarnation), the next copy kept replaces it instead.

### Told apart

`handle.saving` becomes `kept-here` where it would be `offline`, once the unsent rows are
written: stored on the device, not yet on the server. Without `local` it stays `offline`. A
failed write to IndexedDB is reported with an event, and `saving` stays `offline`; an update
listener never throws.

## Decided

1. **A person's own work outlives a document that goes:** kept as handed back, readable, only
   what they wrote themselves, until the app lets it go.
2. **A second tab on the same document writes as the first,** its unsent rows its own.
3. **Opt-in:** the app gives `local`.
