// Several editors of one person on one awareness: each minds its own cursor
import { describe, expect, it } from 'vitest'
import * as Y from '@y/y'
import { Awareness } from '@y/protocols/awareness'
import { Editor, Transforms, type Descendant } from 'slate'
import { bindField } from '../../lib/yjs/binding'
import { seedField } from '../../lib/yjs/model'
import { cursorState, withSharedCursor } from '../../lib/yjs/cursors'
import { makeEditor } from './_helpers'

const paragraph = (id: string, text: string) =>
  ({ id, type: 'base/text', class: 'text', children: [{ text }] }) as Descendant

function two() {
  const doc = new Y.Doc()
  seedField(doc.get('f'), [paragraph('a', 'One'), paragraph('b', 'Two')])
  const awareness = new Awareness(doc)
  const first = makeEditor()
  bindField(first, doc.get('f'))
  const second = makeEditor()
  bindField(second, doc.get('f'), { origin: {} })
  const stopFirst = withSharedCursor(first, awareness)
  const stopSecond = withSharedCursor(second, awareness)
  const shown = () => JSON.stringify(awareness.getLocalState()?.selection ?? null)
  return { first, second, stopFirst, stopSecond, shown }
}

describe('shared cursors', () => {
  it('an editor without a selection never clears another editor’s cursor', () => {
    const { first, second, shown } = two()
    Transforms.select(first, Editor.end(first, [0]))
    first.onChange()
    const firsts = JSON.stringify(cursorState(first, first.selection))
    expect(shown()).toBe(firsts)
    second.onChange()
    expect(shown()).toBe(firsts)
  })

  it('sends a cursor again after another editor showed its own', () => {
    const { first, second, shown } = two()
    Transforms.select(first, Editor.end(first, [0]))
    first.onChange()
    const firsts = shown()
    Transforms.select(second, Editor.end(second, [1]))
    second.onChange()
    expect(shown()).not.toBe(firsts)
    first.onChange()
    expect(shown()).toBe(firsts)
  })

  it('takes its cursor with it when it stops, unless another is showing', () => {
    const { first, second, stopFirst, stopSecond, shown } = two()
    Transforms.select(first, Editor.end(first, [0]))
    first.onChange()
    stopSecond()
    expect(shown()).not.toBe('null')
    stopFirst()
    expect(shown()).toBe('null')
    expect(second.selection).toBeNull()
  })
})
