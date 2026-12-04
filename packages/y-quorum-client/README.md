# @dotvoid/y-quorum-client

The client of [`@dotvoid/y-quorum`](https://github.com/dotvoid/textbit/tree/main/packages/y-quorum),
for the browser and for Node. One connection carries any number of documents, opened in full or
watched as a few fields, and the same document can be shown in several editable views of one
page. Textbit editors bind to a document's text fields; comments, suggestions, who wrote what,
versions and records come with it.

```bash
npm install @dotvoid/y-quorum-client @dotvoid/textbit @y/y @y/protocols lib0 slate
```

During the beta, install it with the `next` tag, and Y.js at the release candidate textbit is built against:

```bash
npm install @dotvoid/y-quorum-client@next @dotvoid/textbit@next @y/y@14.0.0-rc.30 @y/protocols@1.0.6-rc.1 lib0@^1.0.0-rc.36 slate
```

## In short

```tsx
import * as Y from '@y/y'
import { Textbit } from '@dotvoid/textbit'
import { Text, Bold, Italic } from '@dotvoid/textbit-plugins'
import { createClient, indexedDb } from '@dotvoid/y-quorum-client'
import { QuorumProvider, useDocument, useField, useSaving } from '@dotvoid/y-quorum-client/react'

const client = createClient({
  url: 'ws://localhost:1234',
  token,
  local: indexedDb(),     // optional: keep documents and unsent work on the device
  person: 'person:alice'  // whose copies they are
})
const plugins = [Text(), Bold(), Italic()]

export const App = () => (
  <QuorumProvider client={client}>
    <Note id='note-1' />
  </QuorumProvider>
)

const Note = ({ id }: { id: string }) => {
  // Opened while shown, let go when not; created in the person's name if it does not exist
  const { handle, generation } = useDocument('demo', id, {
    create: { type: 'example/note', initial: { title: 'Untitled' } }
  })
  const body = useField(handle, 'body')
  const saving = useSaving(handle) // 'saved', 'sending', 'kept-here', 'offline', ...
  if (!handle || !(body instanceof Y.Node)) {
    return null
  }
  // After a refused change the content is a new Y.Doc: the generation binds the editor afresh
  return (
    <Textbit.Root key={generation} value={body} awareness={handle.awareness} plugins={plugins}>
      <Textbit.Editable aria-label='Note' />
      <p role='status'>{saving}</p>
    </Textbit.Root>
  )
}
```

- `handle.content` is the document's tree: plain fields are attributes, text fields are nodes
  an editor binds to.
- The server decides what the person may do (`handle.capabilities`) and refuses the rest. A
  refused change is undone, and offered back as the person's suggestion where they may
  suggest; the app hears of it either way.
- With `local`, work survives a reload, a crash or a closed browser. What the server can no
  longer take, because the document was deleted or access was lost, is listed by
  `client.handedBack()` in readable form, for the app to show and let go.
- `handle.claimOrigin({ agent })` lets an agent work through the person's connection, its
  changes recorded as the agent's, for the person.
- Without React, `client.open(namespace, id)` gives the same handle; see the guide.

The document model (`defineType`, the field kinds, `toJSON` and the content helpers) is in
`@dotvoid/y-quorum-client/model`; the package itself is the client alone, and needs neither
Slate nor textbit at run time. `@dotvoid/y-quorum-client/react` is the React entry, and React
is needed only there. `@dotvoid/y-quorum-client/protocol` is the wire format, internal to the
server.

## Documentation

- [y-quorum, the client](https://github.com/dotvoid/textbit/blob/main/docs/guides/y-quorum-client.md):
  connecting, documents and views, editors, comments, suggestions, versions, rejections, agents
- [y-quorum, the server](https://github.com/dotvoid/textbit/blob/main/docs/guides/y-quorum.md)
- [Suggestions](https://github.com/dotvoid/textbit/blob/main/docs/guides/suggestions.md)

## Licence

MIT
