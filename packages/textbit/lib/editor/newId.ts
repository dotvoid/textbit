// Where every new id comes from: the host's generator, given to the editor, or
// a random UUID. Ids go through here only, so a host's own ids reach every
// element textbit makes. The lint config keeps crypto.randomUUID to this file.
import type { Editor } from 'slate'

/** Makes a new id, unique in the document: an element's, a comment's */
export type NewId = () => string

const NEW_ID = new WeakMap<Editor, NewId>()

/** A random UUID, the ids textbit makes when the host gives no generator */
export const randomId: NewId = () => crypto.randomUUID()

/** Remember the generator of an editor's new ids */
export function rememberNewId(editor: Editor, newId: NewId | undefined): void {
  if (newId) {
    NEW_ID.set(editor, newId)
  } else {
    NEW_ID.delete(editor)
  }
}

/** A new id for something in an editor's document, from its generator */
export function newIdFor(editor: Editor): string {
  return (NEW_ID.get(editor) ?? randomId)()
}
