// @vitest-environment node
import { describe, test, expect } from 'vitest'
import { Editor, Node, Transforms, type Descendant, type Element } from 'slate'
import * as Y from '@y/y'
import { Awareness } from '@y/protocols/awareness'
import { createTextbitEditor } from '../lib/editor/createTextbitEditor'
import { fieldToValue, seedField, sharedOf } from '../lib/yjs'

function paragraph(id: string, text: string): Descendant {
  return { id, type: 'base/text', class: 'text', properties: {}, children: [{ text }] } as Descendant
}

describe('createTextbitEditor', () => {
  test('edits a document with core rules and no user interface', () => {
    const editor = createTextbitEditor({ value: [paragraph('a', 'Hello')] })

    Transforms.select(editor, Editor.end(editor, [0]))
    editor.insertBreak()
    editor.insertText('World')

    expect(editor.children).toHaveLength(2)
    expect(Editor.string(editor, [1])).toBe('World')
    const ids = editor.children.map((n) => (n as { id?: string }).id)
    expect(new Set(ids).size).toBe(2)
  })

  test('repairs a typeless top-level element when normalized', () => {
    const editor = createTextbitEditor({
      value: [{ id: 'x', class: 'text', properties: {}, children: [{ text: 'a' }] } as unknown as Descendant]
    })
    Editor.normalize(editor, { force: true })

    expect((editor.children[0] as { type?: string }).type).toBe('base/text')
  })

  test('uses the given language, or English', () => {
    expect(createTextbitEditor({ lang: 'sv' }).lang).toBe('sv')
  })

  test('collaborates through a shared document', () => {
    const shared = new Y.Doc().get('body')
    seedField(shared, [paragraph('a', 'Hello')] as Element[])

    const editor = createTextbitEditor({ shared })
    Transforms.insertText(editor, '!', { at: Editor.end(editor, [0]) })
    expect(Editor.string(editor, [0])).toBe('Hello!')

    expect(Node.string(fieldToValue(shared)[0])).toBe('Hello!')
    sharedOf(editor)?.release()
  })
})

describe('a shared editor released', () => {
  test('sends its cursor no more', async () => {
    const doc = new Y.Doc()
    const field = doc.get('body')
    seedField(field, [{ id: 'p', type: 'core/text', class: 'text', children: [{ text: 'abc' }] }])
    const awareness = new Awareness(doc)
    const editor = createTextbitEditor({ shared: field, awareness })
    sharedOf(editor)!.release()
    awareness.setLocalStateField('selection', 'before')
    Transforms.select(editor, { path: [0, 0], offset: 1 })
    // Slate tells of changes a moment later
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(awareness.getLocalState()?.selection).toBe('before')
  })
})

describe('a value from textbit 2', () => {
  // A Y.XmlText of Y.js 13, as a 2.x app gave the editor: not a Y.js 14 node
  const fromYjs13 = { doc: {}, _start: null, length: 0 } as unknown as Y.Node

  test('is refused, saying what to give instead', () => {
    expect(() => createTextbitEditor({ shared: fromYjs13 })).toThrow(/Y\.js 14 field.*Y\.XmlText from Y\.js 13/)
    expect(() => createTextbitEditor({ value: fromYjs13 as unknown as Descendant[] })).toThrow(TypeError)
  })

  test('nor is a document passed where a field belongs', () => {
    expect(() => createTextbitEditor({ shared: [] as unknown as Y.Node })).toThrow(TypeError)
  })
})
