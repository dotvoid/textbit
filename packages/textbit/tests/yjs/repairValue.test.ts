// @vitest-environment node
// Repairing a document held as a value: the same repair as a shared field's
import { describe, expect, it } from 'vitest'
import * as Y from '@y/y'
import type { Descendant } from 'slate'
import {
  fieldToValue, repairField, repairValue, seedField, Text, validate,
  type TBPluginDefinition
} from '../../lib/headless'

const p = (id: string | undefined, text: string): Descendant =>
  ({ ...(id ? { id } : {}), class: 'text', type: 'base/text', children: [{ text }] }) as Descendant

// A box that holds exactly one body
const box: TBPluginDefinition = {
  class: 'block',
  name: 'test/box',
  element: {
    class: 'block',
    children: [{ type: 'body', class: 'text', constraints: { min: 1, max: 1 } }]
  }
}
const plugins = [Text(), box]

const boxOf = (id: string, children: Descendant[]): Descendant =>
  ({ id, class: 'block', type: 'test/box', children }) as Descendant
const body = (id: string | undefined, text: string): Descendant =>
  ({
    ...(id ? { id } : {}), class: 'text', type: 'test/box/body', children: [{ text }]
  }) as Descendant

function counter() {
  let n = 0
  return () => `n${++n}`
}

/** A value as a field holds it, which keeps no empty properties */
function asField(value: Descendant[]): Descendant[] {
  const doc = new Y.Doc()
  seedField(doc.get('f'), structuredClone(value))
  return fieldToValue(doc.get('f'))
}

/** The same content repaired both ways */
function both(value: Descendant[]) {
  const doc = new Y.Doc()
  seedField(doc.get('f'), structuredClone(value))
  const fieldChanged = repairField(doc.get('f'), { plugins, newId: counter() })
  const field = fieldToValue(doc.get('f'))
  const repaired = repairValue(value, { plugins, newId: counter() })
  return { field, fieldChanged, repaired }
}

const cases: Array<[string, Descendant[]]> = [
  ['gives missing ids', [p('a', 'One'), p(undefined, 'Two'), boxOf('b', [body(undefined, 'x')])]],
  ['removes a later exact copy', [p('a', 'One'), p('b', 'Two'), p('a', 'One')]],
  ['gives a later copy that differs an id of its own', [p('a', 'One'), p('a', 'Uno')]],
  ['removes a nested exact copy', [boxOf('b', [body('c', 'x'), body('c', 'x')])]],
  ['normalizes a box without its body', [p('a', 'One'), boxOf('b', [])]],
  ['makes a body standing alone a paragraph', [body('c', 'Alone'), p('a', 'One')]]
]

describe('repairValue', () => {
  it.each(cases)('%s, as repairField does', (_, value) => {
    const { field, fieldChanged, repaired } = both(value)
    expect(repaired.changed).toBe(true)
    expect(fieldChanged).toBe(true)
    expect(asField(repaired.value)).toEqual(field)
    expect(validate(repaired.value, plugins)).toEqual([])
  })

  it('leaves the value given as it was', () => {
    const value = [p('a', 'One'), p(undefined, 'Two'), p('a', 'Uno'), boxOf('b', [])]
    const before = structuredClone(value)
    const repaired = repairValue(value, { plugins })
    expect(value).toEqual(before)
    expect(repaired.value).not.toEqual(before)
    // Nothing of it is shared with the repaired value either
    const first = repaired.value[0] as { children: Array<{ text: string }> }
    first.children[0].text = 'Changed'
    expect(value).toEqual(before)
  })

  it('changes nothing in a value that is right', () => {
    const value = [p('a', 'One'), boxOf('b', [body('c', 'x')])]
    const repaired = repairValue(value, { plugins })
    expect(repaired.changed).toBe(false)
    expect(repaired.value).toEqual(value)
  })
})
