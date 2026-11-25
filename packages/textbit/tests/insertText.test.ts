import { describe, expect, test } from 'vitest'
import { Editor, Node, Transforms, type Descendant } from 'slate'
import { createTextbitEditor } from '../lib/headless'

const paragraph = (id: string, text: string) =>
  ({ id, type: 'base/text', class: 'text', children: [{ text }] }) as Descendant

describe('inserting text', () => {
  test('goes where `at` says, not where the selection is', () => {
    const editor = createTextbitEditor({ value: [paragraph('a', 'One'), paragraph('b', 'Two')] })
    Transforms.select(editor, Editor.end(editor, [0]))
    Editor.insertText(editor, 'Second ', { at: { path: [1, 0], offset: 0 } })
    expect(editor.children.map((node) => Node.string(node))).toEqual(['One', 'Second Two'])
  })
})
