// @vitest-environment node
// Older type names: the repair gives an element of an alias the type of now,
// and nothing else does
import { describe, expect, it } from 'vitest'
import * as Y from '@y/y'
import { Editor, Transforms, type Descendant } from 'slate'
import {
  commentAnchor, createTextbitEditor, fieldToValue, repairField, repairValue, resolveAnchor,
  seedField, sharedOf, Text, type TBPluginDefinition
} from '../../lib/headless'

// A box that holds one body, once called `old/box`
const box: TBPluginDefinition = {
  class: 'block',
  name: 'test/box',
  element: {
    class: 'block',
    aliases: ['old/box'],
    children: [{ type: 'body', class: 'text', constraints: { min: 1, max: 1 } }]
  }
}
const plugins = [Text(), box]

const p = (id: string, text: string): Descendant =>
  ({ id, class: 'text', type: 'base/text', children: [{ text }] }) as Descendant
const oldBox = (text: string): Descendant => ({
  id: 'b',
  class: 'block',
  type: 'old/box',
  children: [{ id: 'c', class: 'text', type: 'old/box/body', children: [{ text }] }]
}) as Descendant

const typesOf = (value: Descendant[]): string[] => value.flatMap((node) => {
  const element = node as { type: string, id: string, children: Descendant[] }
  return [`${element.id}:${element.type}`, ...('type' in (element.children[0] ?? {})
    ? typesOf(element.children)
    : [])]
})

describe('aliases in the repair', () => {
  it('renames an aliased element and its children in a field, keeping their ids', () => {
    const doc = new Y.Doc()
    seedField(doc.get('f'), [p('a', 'One'), oldBox('Inside')])
    expect(repairField(doc.get('f'), { plugins })).toBe(true)
    expect(typesOf(fieldToValue(doc.get('f'))))
      .toEqual(['a:base/text', 'b:test/box', 'c:test/box/body'])
  })

  it('renames an aliased element and its children in a value, keeping their ids', () => {
    const { value, changed } = repairValue([p('a', 'One'), oldBox('Inside')], { plugins })
    expect(changed).toBe(true)
    expect(typesOf(value)).toEqual(['a:base/text', 'b:test/box', 'c:test/box/body'])
  })

  it('keeps a comment anchored in the aliased element', () => {
    const doc = new Y.Doc()
    seedField(doc.get('f'), [p('a', 'One'), oldBox('Inside, inside')])
    // Anchored while the box was called so, by the plugin as it was then
    const before = { ...box, name: 'old/box', element: { ...box.element!, aliases: [] } }
    const old = createTextbitEditor({ shared: doc.get('f'), plugins: [Text(), before] })
    const at = { path: [1, 0, 0], offset: 8 }
    const anchor = commentAnchor(old, { anchor: at, focus: { ...at, offset: 14 } })
    expect(anchor?.start).toBeDefined()
    sharedOf(old)?.release()

    const editor = createTextbitEditor({ shared: doc.get('f'), plugins })
    repairField(doc.get('f'), { plugins })
    expect((editor.children[1] as { type: string }).type).toBe('test/box')

    const range = resolveAnchor(editor, anchor!)
    expect(range && Editor.string(editor, range)).toBe('inside')
    // By its positions alone, which follow the element itself
    const positions = resolveAnchor(editor, { start: anchor!.start, end: anchor!.end, quote: '' })
    expect(positions).toEqual(range)
    sharedOf(editor)?.release()
  })

  it('is not done by the editor: editing leaves an aliased element as it is', () => {
    const editor = createTextbitEditor({ value: [p('a', 'One'), oldBox('Inside')], plugins })
    Editor.normalize(editor, { force: true })
    Transforms.insertText(editor, 'x', { at: Editor.end(editor, [1]) })
    Transforms.select(editor, Editor.end(editor, [0]))
    editor.insertBreak()
    const paragraph = expect.stringMatching(/:base\/text$/)
    expect(typesOf(editor.children))
      .toEqual(['a:base/text', paragraph, 'b:old/box', 'c:old/box/body'])

    const doc = new Y.Doc()
    seedField(doc.get('f'), [p('a', 'One'), oldBox('Inside')])
    const shared = createTextbitEditor({ shared: doc.get('f'), plugins })
    Transforms.insertText(shared, 'x', { at: Editor.end(shared, [1]) })
    Editor.normalize(shared, { force: true })
    expect(typesOf(fieldToValue(doc.get('f'))))
      .toEqual(['a:base/text', 'b:old/box', 'c:old/box/body'])
    sharedOf(shared)?.release()
  })
})

describe('aliases in the registry', () => {
  const plugin = (name: string, aliases?: string[]): TBPluginDefinition => ({
    class: 'block',
    name,
    element: { class: 'block', ...(aliases ? { aliases } : {}) }
  })

  it('refuses an alias that is another plugin\'s name', () => {
    expect(() => createTextbitEditor({ plugins: [box, plugin('old/box')] }))
      .toThrow(/alias old\/box of plugin test\/box/)
    expect(() => createTextbitEditor({ plugins: [plugin('old/box'), box] }))
      .toThrow(/alias old\/box of plugin test\/box/)
  })

  it('refuses an alias that is a registered type', () => {
    expect(() => createTextbitEditor({ plugins: [Text(), plugin('test/other', ['base/text'])] }))
      .toThrow(/alias base\/text/)
  })

  it('refuses an alias that is another plugin\'s alias', () => {
    expect(() => createTextbitEditor({ plugins: [box, plugin('test/other', ['old/box'])] }))
      .toThrow(/also an alias of plugin test\/box/)
  })

  it('takes aliases that clash with nothing', () => {
    expect(() => createTextbitEditor({ plugins: [box, plugin('test/other', ['old/other'])] }))
      .not.toThrow()
  })
})
