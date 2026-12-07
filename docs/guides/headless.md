# Without a user interface

`createTextbitEditor` builds the editor `Textbit.Root` uses, with the same plugins and the same
rules, but without React or a browser. Use it to read, change or check documents on a server,
in a script, in a test or in an agent's tools.

## Why it exists

A document is only as consistent as the code that writes it. If a server wrote documents with
its own code, it would have to know every rule the plugins keep: that an image has exactly one
caption, that a list holds list items, which ids are taken. A headless editor applies those
rules for it, in the same repairs the editor makes as people type. What a script writes is then
what an editor would have written.

That is why plugins are split into a definition and a view. The definition holds everything but
the look, and needs nothing from React or the DOM, so the headless editor can load it anywhere.

## Changing a document

```ts
import { Editor, Transforms } from 'slate'
import type { Descendant } from 'slate'
import { createTextbitEditor } from '@dotvoid/textbit/headless'
import { Text, Bold, Image } from '@dotvoid/textbit-plugins/definitions'

const plugins = [Text(), Bold(), Image()]

export function addByline(document: Descendant[], byline: string): Descendant[] {
  const editor = createTextbitEditor({ plugins, value: document, lang: 'en' })

  // Repair what the document brought with it, as an editor would on load
  Editor.normalize(editor, { force: true })

  Transforms.insertNodes(editor, {
    id: crypto.randomUUID(),
    type: 'base/text',
    class: 'text',
    properties: {},
    children: [{ text: byline, 'base/bold': true }]
  }, { at: [editor.children.length] })

  return editor.children
}
```

Every Slate transform and query works on it, as do textbit's helpers. Each change is repaired
as it is made, as in the editor.

## Options

| Option | |
|---|---|
| `plugins` | The plugin definitions. Plugins with views work too; the views are not used. Without any, core's plain paragraph. |
| `value` | The document, when it is not shared |
| `lang` | The document's language. Not given: the runtime's, `navigator.language`, which browsers and Node 21 or later have, else `'en'`. On a server, give it: the machine's language is rarely the document's. |
| `shared` | A text field of a Y.js 14 document to edit, a `Y.Node`. See below. |
| `origin` | With `shared`: the origin of this editor's own changes, to recognise them elsewhere |
| `renderer` | With `shared`: show the field through a Y.js 14 renderer, such as the suggestions view of a fork |
| `awareness`, `cursor` | Share a cursor, as for `Textbit.Root` |
| `isActive` | With `awareness`: whether the editor is in use, so its cursor is sent. Default: always. |
| `onSpellcheck`, `spellcheckDebounce` | Spellcheck the text, as for `Textbit.Root` |
| `editor` | A Slate editor to build on, instead of a new one |
| `newId` | Makes the id of every element the editor makes. Default: `crypto.randomUUID()`. |

## The entries

**`@dotvoid/textbit/headless`** loads neither React nor anything that needs a browser; a test
in textbit keeps it that way. It has:

- `createTextbitEditor`
- `TEXT_TYPE`, and core's plain paragraph plugin `Text`
- the helpers `TextbitEditor`, `TextbitElement` and `TextbitPlugin`
- `getSchema`, `validate` and `toJsonSchema`; see [Schema and validation](./schema-and-validation.md)
- the suggestion functions for an editor showing a fork, `suggestedChanges`, `acceptChange`
  and `rejectChange`; see [Suggestions](./suggestions.md)
- for shared documents, `bindField`, `sharedOf`, `seedField` and `fieldToValue`, the relative
  positions `pointToRelativePosition` and the rest, and `withSharedCursor` and `remoteCursors`;
  see [Collaboration](./collaboration.md)
- `AGENT_PRESENCE_FIELD` and `diffWords`, for agents; see [Agents](./agents.md)
- the types a plugin definition needs: `TBPluginDefinition`, `TBElementSpec`, `TBAction`,
  `TBElementSchema` and the rest

The main entry, `@dotvoid/textbit`, has all of these as well, for code that has React anyway,
but core's `Text` plugin: it is among `Plugins` there.

**`@dotvoid/textbit-plugins/definitions`** has every ready-made plugin with the same name and
options as in the main entry, without its view.

For your own plugins, keep the definition in a file that imports nothing from React, and
import that file. See [Plugins](./plugins.md#writing-a-plugin).

## A shared document

With `shared`, the editor is bound to a text field of a Y.js 14 document at once: it shows the
field, and each change goes into it as it is made. There is nothing to connect or flush. Release
the binding when done:

```ts
import type * as Y from '@y/y'
import { Transforms } from 'slate'
import { createTextbitEditor, sharedOf } from '@dotvoid/textbit/headless'
import { Text } from '@dotvoid/textbit-plugins/definitions'

export function replaceTitle(field: Y.Node, title: string) {
  const editor = createTextbitEditor({ plugins: [Text()], shared: field })
  try {
    Transforms.insertText(editor, title, { at: [0] })
  } finally {
    sharedOf(editor)?.release()
  }
}
```

Anything that writes to a shared document outside an editor should write this way, so what it
writes is repaired before it reaches the document. Loading the field writes nothing, and neither
does following what others change: only the editor's own changes are repaired. See
[Collaboration](./collaboration.md#repairs-in-a-shared-document).

## Repairing a shared document

What an editor finds broken in a shared document, it shows as it is. Two people's changes can
each be valid and still merge into a shape neither made: a block both moved at once is there
twice, as Y.js moves by copying; a list one person numbered while the other added a bullet
item holds both kinds. Repairing that is for the document's owner, such as the server holding
it, and nobody else, so that two peers never make the same repair at once. `repairField` does
it:

```ts
import { repairField } from '@dotvoid/textbit/headless'
import { Text, Bold, Image } from '@dotvoid/textbit-plugins/definitions'

// Run by the document's owner, after others' changes have merged
const changed = repairField(field, { plugins: [Text(), Bold(), Image()], origin: { repair: true } })
```

It normalizes every element as an editor normalizes its own changes, and makes ids unique: of
elements with the same id, the first in the field stays, a later exact copy is removed, and a
later one that differs gets an id of its own, so nothing anyone wrote is lost. The repairs go
into the field as ordinary changes under `origin`; a field that is right gets none. y-quorum
calls it for you.

An element of a type's older name, one of its plugin's `aliases`, gets the type of now, as an
attribute change that keeps its id and what is anchored in it. See
[Renaming a type](./plugins.md#renaming-a-type).

The ids it gives come from `newId`, as in the editor; give it the same generator the field's
editors have. Default: `crypto.randomUUID()`.

A document kept as a value, not in a shared field, is repaired the same way with `repairValue`.
It takes the same `plugins` and `newId`, repairs a copy and leaves the value given as it was:

```ts
import type { Descendant } from 'slate'
import { repairValue } from '@dotvoid/textbit/headless'
import { Text, Bold, Image } from '@dotvoid/textbit-plugins/definitions'

export function repaired(stored: Descendant[]): Descendant[] {
  const { value, changed } = repairValue(stored, { plugins: [Text(), Bold(), Image()] })
  return changed ? value : stored
}
```

Y.js 14 takes the same view: a node's content cannot be kept valid as it changes, since any
remote update may break it again, so the value is checked after the fact.

### When another server holds the document

A server not written in JavaScript can still be the owner that repairs. It hands the
document to a JavaScript process for each repair, and gets back only the repair's changes:

```ts
import * as Y from '@y/y'
import { repairField } from '@dotvoid/textbit/headless'
import { Text, Bold, Image } from '@dotvoid/textbit-plugins/definitions'

const plugins = [Text(), Bold(), Image()]

export function repairUpdate(
  update: Uint8Array,
  clientID: number,
  newId: () => string
): Uint8Array | null {
  const doc = new Y.Doc()
  // Before anything is written: the repair writes as this client
  doc.clientID = clientID
  Y.applyUpdate(doc, update)
  const before = Y.encodeStateVector(doc)
  const changed = repairField(doc.get('body'), { plugins, newId })
  return changed ? Y.encodeStateAsUpdate(doc, before) : null
}
```

- **The whole state.** The update must hold the field's whole state, not only its latest
  changes: the repair may remove or move anything in it.
- **A client ID of its own.** Every call writes as a Y.js client, and two writers with the
  same client ID corrupt a document. Give each call an ID nobody has written to the document
  with: not in its state vector, and not one of the server's own writers.
- **Ids.** Give `newId` the generator the document's editors use, so ids look the same
  whoever made them.
- **Anchors.** A server that writes comment anchors into a format of its own finds them with
  `anchorRanges`, in a field rebuilt the same way. See
  [Comments](./the-editor.md#comments).

Textbit is built and tested for browsers and Node. Running it anywhere else is up to the
server's own setup.

## What it is not

The editor's type is the same as in the browser, and includes slate-react's `ReactEditor`, so
one plugin's code serves both. There is no DOM behind a headless editor, though: anything that
needs one, such as `ReactEditor.focus` or finding an element's DOM node, fails. Keep such code
in the plugin's view, or in action handlers that only run in the browser.

## Next

- [Schema and validation](./schema-and-validation.md)
- [Collaboration](./collaboration.md)
- [Agents](./agents.md): editing with AI agents, built on the headless editor.
- The API reference has `createTextbitEditor` and every helper.
