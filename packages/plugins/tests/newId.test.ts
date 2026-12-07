// The ready-made plugins make their elements' ids with the editor's generator,
// as textbit itself does, so a host's ids reach what their actions insert
import { describe, test, expect } from 'vitest'
import { Editor, Element, Node, Transforms, type Descendant } from 'slate'
import { createTextbitEditor, type TBPluginDefinition } from '@dotvoid/textbit/headless'
import {
  Blockquote, CodeBlock, Image, Link, Table, Text, UnorderedList
} from '../lib/definitions'

const p = (id: string, text: string): Descendant =>
  ({ id, class: 'text', type: 'base/text', children: [{ text }] }) as Descendant

function counter() {
  let n = 0
  return () => `n${++n}`
}

function editorWith(plugin: TBPluginDefinition, text = 'Hello') {
  const editor = createTextbitEditor({
    plugins: [Text(), plugin], value: [p('a', text)], newId: counter()
  })
  Transforms.select(editor, Editor.end(editor, [0]))
  return editor
}

function run(plugin: TBPluginDefinition, name: string, editor: Editor) {
  const action = plugin.actions?.find((a) => a.name === name)
  if (!action) {
    throw new Error(`${plugin.name} has no ${name}`)
  }
  action.handler({ editor, type: plugin.name } as never)
}

/** Every element id in the document but the paragraph's own */
const madeIds = (editor: Editor) => [...Node.elements(editor)]
  .map(([node]) => node.id)
  .filter((id) => id !== 'a')

describe('ids from the editor', () => {
  test.each([
    ['a table', Table()],
    ['a quote', Blockquote()],
    ['a code block', CodeBlock()]
  ])('%s, inserted', (_, plugin) => {
    const editor = editorWith(plugin)
    run(plugin, 'insert', editor)
    const ids = madeIds(editor)
    expect(ids.length).toBeGreaterThan(1)
    expect(ids.every((id) => typeof id === 'string' && /^n\d+$/.test(id))).toBe(true)
  })

  test('a list, made of paragraphs', () => {
    const plugin = UnorderedList()
    const editor = editorWith(plugin)
    run(plugin, 'toggle', editor)
    expect(editor.children[0]).toMatchObject({ id: 'n1', type: 'base/unordered-list' })
  })

  test('a link, wrapped around the selection', () => {
    const plugin = Link()
    const editor = editorWith(plugin)
    Transforms.select(editor, { anchor: { path: [0, 0], offset: 0 }, focus: { path: [0, 0], offset: 5 } })
    run(plugin, 'edit', editor)
    const [link] = Editor.nodes(editor, {
      at: [], match: (n) => Element.isElement(n) && n.type === 'base/link'
    })
    expect(link?.[0]).toMatchObject({ id: 'n1' })
  })

  test('an uploaded image', async () => {
    const plugin = Image({ upload: async () => ({ src: 'https://cdn.example/1.png' }) })
    const editor = editorWith(plugin)
    if (!('consumer' in plugin) || !plugin.consumer) {
      throw new Error('Image has no consumer')
    }
    const data = new File(['x'], 'a.png', { type: 'image/png' })
    const result = await plugin.consumer.consume({
      editor, input: { source: 'drop', type: 'image/png', data }
    })
    const image = result?.data as Element
    expect([image.id, ...image.children.map((child) => (child as Element).id)])
      .toEqual(['n1', 'n2', 'n3', 'n4'])
  })
})
