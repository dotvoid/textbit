# The second adopter round: plan

In December 2026 the project behind the [adopter review](adopter-review.md) looked at moving
its fork of textbit 2 to textbit 3, with its own server running our repair in a sandbox. This
is what we take from it, in the order we do it. Items 1 to 7 are done and merged.

## Decided

- **Stored marks stay `true`.** No values, no declared exceptions. Comments are threads beside
  the document with anchors, drawn as decorations: the Y.js 14 way.
- **Anchored data does not travel through copy and paste.** A copy is new text. Data that has
  to go with a copy is made into a new element by the plugin, on purpose, at copy time.
- **Transcripts are structure:** segments as elements, word times in properties. Not marks,
  not anchors per word.
- **Browsers and Node only.** The headless entry is built and tested for those. Running it in
  another runtime, such as a WebAssembly sandbox, is for the host to make work; we keep no
  test for it and work around nothing for it.
- **Y.js 14 only.** Whether another implementation such as yrs matches it is not ours to keep.

## Rules for the work

One branch per item, merged `--no-ff` into `v3` only when lint, types and every test pass,
checked by exit code. Each change gets a test that fails without it. No new names of hosts,
their types or their projects in the repo. No push until the user says so.

## Before 3.0: the next beta

Items 1, 2, 5 and 6 are independent and can run in parallel. 3 needs 2; 4 needs 3; 7 comes
last.

**1. `feat/plugin-host-data`: a typed place for host data.** An empty interface,
`TBPluginHost`, that hosts extend by declaration merging, under an optional `host` field on
every plugin definition. Core never reads it; the registry keeps it as given.
Tests: an augmented interface type-checks on a plugin and is rejected when wrong
(`expectTypeOf`); the value reaches the registered plugin untouched. Docs: the plugin guide.

**2. `feat/new-id-option`: ids from the host.** `newId?: () => string` on
`createTextbitEditor`, `Textbit.Root` and `repairField`, kept per editor and read through one
helper. Plugins and the agent make theirs with `TextbitEditor.newId(editor)`. Every `crypto.randomUUID()` for an element id goes through it: the repair, unique
ids, normalizing, Enter, paste, clipboard, block keys, spelling. A lint rule forbids
`crypto.randomUUID` outside the helper, so new code can't miss it. The comment store gets the
same option.
Tests: a seeded generator gives the same ids for the same repair and the same Enter; the lint
rule catches a direct call.

**3. `feat/repair-value`: the repair on a plain value.** `repairValue(value, options)` returns
the repaired value and whether it changed, through the same loop as `repairField`: rules,
ids given, ids made unique.
Tests: for the same content, `repairValue` and `repairField` give the same result; the input
value is not changed.

**4. `feat/repair-aliases`: old type names, in the repair only.** A plugin's element may
declare `aliases`, older names of its type. `repairField` and `repairValue` rename an
aliased element to the current type, as an attribute change, so its id and everything
anchored in it stay. The editor never renames on its own; until repaired, an aliased element
shows as unknown. The registry refuses an alias that is another plugin's name.
Tests: a field and a value with an aliased element are renamed; a comment anchored in it
still resolves after; a clashing alias is refused.

**5. `feat/anchor-ranges`: anchors placed as offsets.** `anchorRanges(editor, anchors)` gives
each anchor's range as block id and offsets, through `resolveAnchor`: relative positions
first, the quote as fallback. For a server that writes anchors into its own stored format,
with the browser's rules.
Tests: in a field rebuilt from an update, after edits, the ranges match what a bound browser
editor resolves; on a plain value the quote is used.

**6. `feat/plugin-copy-hook`: a plugin shapes what is copied.** An optional `copy(editor,
range)` on the plugin definition, returning the fragment to put on the clipboard, or nothing
to leave it to core. Asked of the innermost element whose plugin has one and that holds the
whole range. Used by copy and cut; a text drag never starts, as each block stops it.
Tests: a plugin turning a range into an element of its own, for copy, cut and drag; a range
across two such elements left to core; plain text copy unchanged. Docs: the plugin guide.

**7. `docs/repair-recipe`: repairing a document held by another server.** In the headless
docs: rebuild a field from the update holding its whole state, set a client ID unique to the
document before anything is applied, repair, return `encodeStateAsUpdate(doc, stateVector)`.
`anchorRanges` for placing anchors. Runs where textbit runs, browsers and Node; other
runtimes are the host's. `formats.md`: one sentence that anchored data does not travel with
copied text.

Then, on the go-ahead, a beta release of the packages that changed, by tag, at most three tags
per push.

## After 3.0

**9. A transcript plugin,** an example in the plugins package, design note first.
- A segment element: the words as text, with `speaker`, `start`, `end` and `words` (each
  word's start and end, in order) as properties.
- The editor that changes a segment's words realigns `words` in the same change with
  `diffWords`: unchanged words keep their times, rewritten ones get none. The repair checks
  that `words` matches the words, for edits made at the same time.
- Playback: the word being played as a decoration, from the active segment only. Seeking: from
  a point to its word's time.
- Copy, through item 6: a range becomes a quote element with the source's id, start, end and a
  snapshot of the word times.
- Sized for an hour of speech: about a thousand segments.

**10. The adopter's later list,** each as an addition when wanted: drop helpers (the
position under a pointer, inserting at a position, the marker; smallest public surface), a
portal container and scale factor for every overlay, a filter for remote cursors, keeping the
selection when the editor rebinds, limiting inlines and marks per element (schema, repair,
menus and agent tools alike), and conformance fixtures, only once Y.js 14.0 is final.

**11. Their fork fixes,** reviewed as pull requests, each with a test: copy and cut without a
Slate range, read-only blocks not draggable, the context menu kept in the viewport, spellcheck
following read-only. Splitting pasted text on blank lines checked against
`pasteToParagraphs` first.

## The reply

Sent by the user, not from here. It says: stored marks stay `true`; comments and timestamps as
anchored or structured data, not marks, and transcripts as segments with a copy hook; the
host-data field, `newId`, `repairValue`, aliases in the repair and `anchorRanges` are coming;
`structuredClone` clones plain JSON; the client ID must be unique per call; we build and test
for browsers and Node, so a QuickJS sandbox, its harness and its CI are theirs; yrs is theirs
to settle.
