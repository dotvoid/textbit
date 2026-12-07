// @vitest-environment node
// Ids from the host: every element id textbit makes comes from the editor's
// generator, so the same generator gives the same ids
import { describe, expect, test } from 'vitest'
import * as Y from '@y/y'
import { createEditor, Editor, Node, Transforms, type Descendant } from 'slate'
import { withReact } from 'slate-react'
import {
  createCommentStore, createTextbitEditor, fieldToValue, repairField, seedField
} from '../lib/headless'
import { ESLint } from 'eslint'
import path from 'node:path'

const p = (id: string | undefined, text: string): Descendant =>
  ({ ...(id ? { id } : {}), class: 'text', type: 'base/text', children: [{ text }] }) as Descendant

/** Ids in order: n1, n2, … */
function counter(prefix = 'n') {
  let n = 0
  return () => `${prefix}${++n}`
}

const idsOf = (value: Descendant[]) => value.map((node) => (node as { id?: string }).id)

describe('newId', () => {
  test('gives the ids a repair gives: missing and duplicated', () => {
    const run = () => {
      const doc = new Y.Doc()
      seedField(doc.get('f'), [p('a', 'One'), p(undefined, 'Two'), p('a', 'Changed')])
      repairField(doc.get('f'), { newId: counter() })
      return idsOf(fieldToValue(doc.get('f')))
    }
    expect(run()).toEqual(['a', 'n1', 'n2'])
    expect(run()).toEqual(run())
  })

  test('gives the id of the paragraph Enter makes', () => {
    const run = () => {
      const editor = createTextbitEditor({ value: [p('a', 'Hello')], newId: counter() })
      Transforms.select(editor, Editor.end(editor, [0]))
      editor.insertBreak()
      Transforms.select(editor, { path: [0, 0], offset: 2 })
      editor.insertBreak()
      return idsOf(editor.children)
    }
    expect(run()).toEqual(['a', 'n2', 'n1'])
  })

  test('gives the ids of pasted paragraphs', () => {
    const editor = createTextbitEditor({
      editor: withReact(createEditor()),
      value: [p('a', '')],
      newId: counter()
    })
    Transforms.select(editor, Editor.end(editor, [0]))
    editor.insertData({
      types: ['text/html', 'text/plain'],
      getData: (type: string) => (type === 'text/plain' ? 'One\n\nTwo\n\nThree' : '<p>x</p>')
    } as unknown as DataTransfer)
    expect(editor.children.map((node) => Node.string(node))).toEqual(['One', 'Two', 'Three'])
    // The empty paragraph pasted into is replaced by the first
    expect(idsOf(editor.children)).toEqual(['n1', 'n2', 'n3'])
  })

  test('gives the comment store its thread and comment ids', () => {
    const author = { kind: 'person', id: 'u', name: 'U' } as const
    const store = createCommentStore({ author, newId: counter('c') })
    const thread = store.create({ block: 'a', quote: 'x' }, 'Hi')
    expect(thread).toBe('c1')
    expect(store.threads[0].comments[0].id).toBe('c2')
    expect(store.reply(thread, 'Again')).toBe('c3')
  })

  test('the lint rule refuses crypto.randomUUID in the library', async () => {
    const root = path.resolve(__dirname, '..')
    const eslint = new ESLint({ cwd: root })
    const code = 'export const id = crypto.randomUUID()\n'
    const [inLib] = await eslint.lintText(code, { filePath: path.join(root, 'lib/some.ts') })
    expect(inLib.messages.map((m) => m.ruleId)).toEqual(['no-restricted-properties'])
    const [inHelper] = await eslint.lintText(code, {
      filePath: path.join(root, 'lib/editor/newId.ts')
    })
    expect(inHelper.messages).toEqual([])
  })
})
