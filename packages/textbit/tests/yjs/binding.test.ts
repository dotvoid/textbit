import { describe, expect, it } from 'vitest'
import * as Y from '@y/y'
import { TEXTBIT_2_DOCUMENT } from './_textbit2'
import { Editor, Element, Node, Path, Text, Transforms, createEditor } from 'slate'
import { bindField, prepareBinding } from '../../lib/yjs/binding'
import { blocksOf, canonical, comparable, seedField, fieldToValue as toSlateValue } from '../../lib/yjs/model'
import { hashNode } from '../../lib/utils/hashNode'
import type { Element as SlateElement } from 'slate'
import { makeEditor, Network, newId, random, sample } from './_helpers'

function seeded() {
  const doc = new Y.Doc()
  const field = doc.get('body')
  seedField(field, structuredClone(sample))
  return { doc, field }
}

describe('the mapping', () => {
  it('reads back what was written', () => {
    const { field } = seeded()
    expect(canonical(toSlateValue(field))).toBe(canonical(sample))
  })

  it('reads a Y.js 13 document written by slate-yjs', () => {
    const doc = new Y.Doc()
    Y.applyUpdate(doc, Uint8Array.from(Buffer.from(TEXTBIT_2_DOCUMENT, 'base64')))
    const field = doc.get('content')
    expect(canonical(toSlateValue(field))).toBe(canonical(sample))
  })
})

describe('one editor per client', () => {
  function pair() {
    const network = new Network()
    const a = seeded()
    const b = { doc: network.add(new Y.Doc()) }
    network.add(a.doc)
    const editorA = makeEditor()
    const editorB = makeEditor()
    const bindingA = bindField(editorA, a.field, { origin: { name: 'A' } })
    const bindingB = bindField(editorB, b.doc.get('body'), { origin: { name: 'B' } })
    const same = () => {
      expect(bindingA.check()).toBe(true)
      expect(bindingB.check()).toBe(true)
      expect(comparable(editorA.children)).toBe(comparable(editorB.children))
    }
    return { editorA, editorB, bindingA, bindingB, same, network }
  }

  it('typing and deleting', () => {
    const { editorA, editorB, same } = pair()
    Transforms.insertText(editorA, 'Old ', { at: { path: [0, 0], offset: 2 } })
    same()
    Transforms.delete(editorB, { at: { path: [1, 0], offset: 0 }, distance: 3 })
    same()
    Transforms.delete(editorA, { at: { anchor: { path: [1, 0], offset: 1 }, focus: { path: [1, 4], offset: 3 } } })
    same()
  })

  it('marks, inline elements, properties', () => {
    const { editorA, editorB, same } = pair()
    Transforms.setNodes(editorA, { bold: true } as Partial<Text>, {
      at: { anchor: { path: [0, 0], offset: 2 }, focus: { path: [0, 0], offset: 9 } },
      match: Text.isText,
      split: true
    })
    same()
    Transforms.unsetNodes(editorB, 'bold', { at: [1], match: Text.isText, mode: 'all' })
    same()
    Transforms.insertNodes(editorB, {
      id: 'l2', type: 'core/link', class: 'inline', properties: { url: 'https://x' }, children: [{ text: 'link' }]
    } as SlateElement, { at: { path: [0, 0], offset: 1 } })
    same()
    Transforms.setNodes(editorA, { properties: { role: 'heading-2', size: 2 } } as Partial<SlateElement>, { at: [0] })
    same()
  })

  it('splitting, merging, moving, inserting and removing blocks', () => {
    const { editorA, editorB, same } = pair()
    Transforms.splitNodes(editorA, { at: { path: [1, 0], offset: 3 }, always: true })
    Transforms.setNodes(editorA, { id: 'split' } as Partial<SlateElement>, { at: [2] })
    same()
    Transforms.mergeNodes(editorB, { at: [2] })
    same()
    Transforms.moveNodes(editorA, { at: [0], to: [2] })
    same()
    Transforms.moveNodes(editorB, { at: [1, 1], to: [1, 0] })
    same()
    Transforms.insertNodes(editorA, { id: 'new', type: 'core/text', class: 'text', children: [{ text: 'New' }] } as SlateElement, { at: [1] })
    same()
    Transforms.removeNodes(editorB, { at: [0] })
    same()
  })
})

describe('several editors on one text field', () => {
  it('keeps undo per editor', () => {
    const { field } = seeded()
    const one = makeEditor()
    const two = makeEditor()
    const first = bindField(one, field, { origin: { name: 'one' } })
    const second = bindField(two, field, { origin: { name: 'two' } })
    Transforms.insertText(one, 'ONE ', { at: { path: [0, 0], offset: 0 } })
    Transforms.insertText(two, ' TWO', { at: { path: [0, 0], offset: 18 } })
    expect(Node.string(two.children[0])).toBe('ONE A harbour town TWO')
    one.undo()
    expect(Node.string(one.children[0])).toBe('A harbour town TWO')
    expect(Node.string(two.children[0])).toBe('A harbour town TWO')
    two.undo()
    expect(Node.string(two.children[0])).toBe('A harbour town')
    expect(first.check() && second.check()).toBe(true)
  })

  it('keeps a caret in the other editor where it was', () => {
    const { field } = seeded()
    const one = makeEditor()
    const two = makeEditor()
    bindField(one, field)
    bindField(two, field)
    Transforms.select(two, { path: [1, 4], offset: 4 }) // " all| winter."
    Transforms.insertText(one, 'Small ', { at: { path: [1, 0], offset: 0 } })
    Transforms.setNodes(one, { italic: true } as Partial<Text>, { at: [1, 4], match: Text.isText })
    const point = two.selection!.anchor
    const text = Node.get(two, point.path) as Text
    expect(text.text.slice(0, point.offset)).toBe(' all')
  })
})

describe('what the review found', () => {
  it('keeps a caret by its character when bold text comes before it', () => {
    const doc = new Y.Doc()
    const field = doc.get('body')
    seedField(field, [{ id: 'p', type: 'core/text', class: 'text', children: [{ text: 'hello world' }] }])
    const one = makeEditor()
    const two = makeEditor()
    bindField(one, field)
    bindField(two, field)
    Transforms.select(two, { path: [0, 0], offset: 11 })
    Transforms.insertNodes(one, { text: 'X', bold: true } as Text, { at: { path: [0, 0], offset: 0 } })
    expect(Editor.string(two, { anchor: Editor.start(two, [0]), focus: two.selection!.anchor }))
      .toBe('Xhello world')
  })

  it('follows another editor writing under the same origin', () => {
    const doc = new Y.Doc()
    const field = doc.get('body')
    seedField(field, [{ id: 'p', type: 'core/text', class: 'text', children: [{ text: 'abc' }] }])
    const agentOrigin = { agent: true }
    const person = makeEditor()
    const agent = makeEditor()
    const personBinding = bindField(person, field)
    const agentBinding = bindField(agent, field, { origin: agentOrigin })
    personBinding.withOrigin(agentOrigin, () => {
      Transforms.insertText(person, 'X', { at: { path: [0, 0], offset: 0 } })
    })
    Transforms.insertText(agent, 'Y', { at: { path: [0, 0], offset: 0 } })
    expect(Node.string(person.children[0])).toBe('YXabc')
    expect(personBinding.check() && agentBinding.check()).toBe(true)
  })

  it('removes an attribute set to null, as Slate does', () => {
    const { field } = seeded()
    const editor = makeEditor()
    const binding = bindField(editor, field)
    Transforms.setNodes(editor, { foo: 'bar' } as Partial<SlateElement>, { at: [0] })
    // As an operation: setNodes leaves a null out of it, others need not
    editor.apply({
      type: 'set_node', path: [0], properties: { foo: 'bar' } as Partial<SlateElement>,
      newProperties: { foo: null } as unknown as Partial<SlateElement>
    })
    expect((field.get(0) as Y.Node).getAttrs()).not.toHaveProperty('foo')
    expect(binding.check()).toBe(true)
  })
})

describe('loading and remote changes never write', () => {
  it('writes nothing when an editor binds or follows others', () => {
    const network = new Network()
    const doc = new Y.Doc()
    const a = { doc, field: doc.get('body') }
    network.add(a.doc)
    const b = network.add(new Y.Doc())
    let writes = 0
    b.on('update', (_u: Uint8Array, origin: unknown) => {
      if (origin !== network) {
        writes++
      }
    })
    // A block without an id, which textbit would give one on its own edits
    a.doc.transact(() => {
      seedField(a.field, [{ type: 'core/text', class: 'text', children: [{ text: 'no id' }] } as SlateElement])
    })
    const editor = makeEditor()
    const { normalizeNode } = editor
    let normalized = 0
    editor.normalizeNode = (entry, options) => {
      normalized++
      normalizeNode(entry, options)
    }
    bindField(editor, b.get('body'))
    Transforms.insertText(makeAndBind(a.field), 'x', { at: { path: [0, 0], offset: 0 } })
    expect(writes).toBe(0)
    expect(normalized).toBe(0)
  })
})

describe('relative positions', () => {
  it('keep a cursor where it was through others typing before it', () => {
    const { doc, field } = seeded()
    const paragraph = field.get(1) as Y.Node
    const position = Y.createRelativePositionFromTypeIndex(paragraph, 8) // "Boats re|st"
    const editor = makeEditor()
    bindField(editor, field)
    Transforms.insertText(editor, 'Two ', { at: { path: [1, 0], offset: 0 } })
    const absolute = Y.createAbsolutePositionFromRelativePosition(position, doc)
    expect(absolute?.index).toBe(12)
  })
})

// SPIKE_SEEDS and SPIKE_STEPS make it the release gate's size
const SEEDS = Number(process.env.SPIKE_SEEDS ?? 5)
const STEPS = Number(process.env.SPIKE_STEPS ?? 300)

describe('convergence under random edits', () => {
  const variants: Array<[string, Variant]> = [
    ['', {}],
    [' with undo and redo', { undo: true }],
    [' with a normalizer that deletes', { normalizer: true }],
    [' while one editor composes', { compose: true }],
    [' with all of them', { undo: true, normalizer: true, compose: true }]
  ]
  for (const [name, variant] of variants) {
    for (const live of [true, false]) {
      for (let seed = 1; seed <= SEEDS; seed++) {
        it(`${live ? 'live' : 'delayed'} sync${name}, seed ${seed}`, () => {
          fuzz(seed, live, STEPS, variant)
        })
      }
    }
  }
})

describe('remote changes arriving together', () => {
  it('two remote updates in one tick, one splitting the block the other types in', () => {
    const network = new Network({ live: false })
    const a = seeded()
    network.add(a.doc)
    const b = network.add(new Y.Doc())
    network.flush()
    const writer = makeAndBind(a.field)
    const reader = makeEditor()
    const binding = bindField(reader, b.get('body'))
    Transforms.insertText(writer, 'Old ', { at: { path: [0, 0], offset: 0 } })
    Transforms.splitNodes(writer, { at: { path: [0, 0], offset: 2 }, always: true })
    Transforms.setNodes(writer, { id: newId() } as Partial<SlateElement>, { at: [1] })
    expect(network.queue.length).toBeGreaterThan(1)
    network.flush()
    expect(binding.check()).toBe(true)
    expect(comparable(blocksOf(reader.children))).toBe(comparable(blocksOf(writer.children)))
  })

  it('a remote update in the middle of the editor’s own transform', () => {
    const network = new Network({ live: false })
    const a = seeded()
    network.add(a.doc)
    const b = network.add(new Y.Doc())
    network.flush()
    const local = makeAndBind(b.get('body'))
    const binding = bindField(makeEditor(), b.get('body'))
    const other = makeAndBind(a.field)
    Transforms.insertText(other, 'Theirs ', { at: { path: [0, 0], offset: 0 } })
    Editor.withoutNormalizing(local, () => {
      Transforms.insertText(local, 'Mine ', { at: { path: [0, 0], offset: 0 } })
      network.flush()
      Transforms.insertText(local, ' too', { at: Editor.end(local, [0]) })
    })
    network.flush()
    expect(binding.check()).toBe(true)
    expect(comparable(blocksOf(local.children))).toBe(comparable(blocksOf(other.children)))
    expect(Node.string(local.children[0])).toContain('Mine ')
    expect(Node.string(local.children[0])).toContain('Theirs ')
  })
})

describe('an editor out of step', () => {
  it('is found by the check, put right by a re-read, or by a change to the same block', () => {
    const { field } = seeded()
    const one = makeEditor()
    const two = makeEditor()
    const binding = bindField(one, field)
    bindField(two, field)
    // A bug elsewhere changes the editor without going through the binding
    one.children = structuredClone(one.children)
    ;(one.children[0] as SlateElement).children = [{ text: 'Wrong' }]
    expect(binding.check()).toBe(false)
    expect(binding.reread()).toBe(true)
    expect(binding.check()).toBe(true)
    // Again: a change to another block leaves it to the check, one to the same block puts it right
    ;(one.children[1] as SlateElement).children = [{ text: 'Wrong too' }]
    Transforms.insertText(two, '!', { at: { path: [0, 0], offset: 0 } })
    expect(binding.check()).toBe(false)
    Transforms.insertText(two, '!', { at: { path: [1, 0], offset: 0 } })
    expect(binding.check()).toBe(true)
  })
})

function makeAndBind(field: Y.Node) {
  const editor = makeEditor()
  bindField(editor, field)
  return editor
}

interface Variant {
  /** Undo and redo among the edits, each step its own */
  undo?: boolean
  /** Every editor removes an empty paragraph it makes, as a plugin's normalizer might */
  normalizer?: boolean
  /** The first editor composes now and then, holding others' changes until it is done */
  compose?: boolean
}

// Two editors on one field in one document, a third on another client
function fuzz(seed: number, live: boolean, steps: number, variant: Variant = {}) {
  const rng = random(seed)
  const network = new Network({ live })
  const a = seeded()
  network.add(a.doc)
  const b = network.add(new Y.Doc())
  let composing = false
  const editors = [
    { editor: makeEditor(), field: a.field, name: 'a1' },
    { editor: makeEditor(), field: a.field, name: 'a2' },
    { editor: makeEditor(), field: b.get('body'), name: 'b' }
  ].map((e, index) => {
    if (variant.normalizer) {
      deletesEmptyParagraphs(e.editor)
    }
    const binding = bindField(e.editor, e.field, {
      origin: { name: e.name },
      ...(variant.undo ? { captureTimeout: 0 } : {}),
      ...(variant.compose && index === 0 ? { isComposing: () => composing } : {})
    })
    return { ...e, binding }
  })

  for (let step = 0; step < steps; step++) {
    const chosen = rng.pick(editors)
    if (variant.compose && chosen === editors[0] && rng.next() < 0.2) {
      // A composition starts, or ends with a change, as an input method's does
      composing = !composing
      if (!composing) {
        chosen.editor.onChange()
      }
      continue
    }
    const before = canonical(chosen.editor.children)
    const operations: unknown[] = []
    const { apply } = chosen.editor
    chosen.editor.apply = (op) => {
      operations.push(op)
      apply(op)
    }
    if (composing && chosen === editors[0]) {
      // What composing does: text typed at the caret
      const texts = [...Node.texts(chosen.editor)]
      if (texts.length) {
        const [leaf, path] = rng.pick(texts)
        Transforms.insertText(chosen.editor, rng.pick(['か', 'な', 'é']), { at: { path, offset: rng.int(leaf.text.length + 1) } })
      }
    } else {
      randomEdit(chosen.editor, rng, variant)
    }
    chosen.editor.apply = apply
    // Editors on one document agree with it after every step; one composing
    // holds others' changes back, by design, until it is done
    for (const e of editors) {
      if (composing && e === editors[0]) {
        continue
      }
      if (!e.binding.check()) {
        if (process.env.SPIKE_DEBUG) {
          console.log('edited by', chosen.name, 'before', before)
          console.log('operations', JSON.stringify(operations))
          console.log(e.name, 'editor', canonical(e.editor.children))
          console.log(e.name, 'y.js  ', canonical(toSlateValue(e.field)))
        }
        throw new Error(`seed ${seed} step ${step}: ${e.name} differs from Y.js`)
      }
    }
    if (!live && rng.next() < 0.3) {
      network.deliver(rng.int(network.queue.length + 1))
    }
  }
  if (composing) {
    composing = false
    editors[0].editor.onChange()
  }
  network.flush()
  const values = editors.map((e) => comparable(blocksOf(e.editor.children)))
  for (const e of editors) {
    expect(e.binding.check(), e.name).toBe(true)
  }
  expect(values[1]).toBe(values[0])
  expect(values[2]).toBe(values[0])
  expect(editors.reduce((n, e) => n + e.binding.stats.rereads, 0)).toBe(0)
}

function randomEdit(editor: Editor, rng: ReturnType<typeof random>, variant: Variant = {}) {
  const texts = [...Node.texts(editor)]
  if (!texts.length) {
    Transforms.insertNodes(editor, paragraph('restart'), { at: [editor.children.length] })
    return
  }
  const [leaf, path] = rng.pick(texts)
  const point = { path, offset: rng.int(leaf.text.length + 1) }
  const kind = rng.int(variant.undo ? 14 : 12)
  switch (kind) {
    case 10:
      // Line breaks in text, at the end of it too
      Transforms.insertText(editor, rng.pick(['\n', 'line\n', 'end\n\n']), { at: point })
      return
    case 11: {
      // An inline element at the caret, beside text or another inline
      const inline = { id: newId(), type: 'core/link', class: 'inline', properties: { url: 'https://example.com' }, children: [{ text: rng.pick(['here', 'there']) }] }
      if (Editor.above(editor, { at: point, match: (n) => Element.isElement(n) && n.class === 'text' })) {
        Transforms.insertNodes(editor, inline as SlateElement, { at: point })
      }
      return
    }
    case 12:
      (editor as Editor & { undo: () => void }).undo()
      return
    case 13:
      (editor as Editor & { redo: () => void }).redo()
      return
    case 0:
    case 1:
    case 2:
      Transforms.insertText(editor, rng.pick(['a', 'bc', ' ', 'word ', 'ö']), { at: point })
      return
    case 3: {
      const [other, otherPath] = rng.pick(texts)
      const end = { path: otherPath, offset: rng.int(other.text.length + 1) }
      Transforms.delete(editor, { at: { anchor: point, focus: end } })
      return
    }
    case 4: {
      const [other, otherPath] = rng.pick(texts)
      const range = { anchor: point, focus: { path: otherPath, offset: rng.int(other.text.length + 1) } }
      const mark = rng.pick(['bold', 'italic'])
      if (rng.next() < 0.5) {
        Transforms.setNodes(editor, { [mark]: true } as Partial<Text>, { at: range, match: Text.isText, split: true })
      } else {
        Transforms.unsetNodes(editor, mark, { at: range, match: Text.isText, split: true })
      }
      return
    }
    case 5: {
      const block = Editor.above(editor, { at: point, match: (n) => Editor.isBlock(editor, n as never) })
      if (block && Editor.isBlock(editor, block[0])) {
        const id = (block[0] as SlateElement).id
        Transforms.splitNodes(editor, { at: point, always: true, match: (n) => n === block[0] })
        // The new half has the old one's id; a normalizer may have removed it already
        const next = Path.next(block[1])
        if (Node.has(editor, next) && (Node.get(editor, next) as SlateElement).id === id) {
          Transforms.setNodes(editor, { id: newId() } as Partial<SlateElement>, { at: next })
        }
      }
      return
    }
    case 6: {
      const top = path[0]
      if (top > 0) {
        const previous = editor.children[top - 1] as SlateElement
        const current = editor.children[top] as SlateElement
        const textual = (el: SlateElement) => el.class === 'text'
        if (textual(previous) && textual(current)) {
          Transforms.mergeNodes(editor, { at: [top] })
        }
      }
      return
    }
    case 7:
      Transforms.setNodes(editor, { properties: { role: rng.pick(['heading-1', 'heading-2', 'preamble']) } } as Partial<SlateElement>, { at: [path[0]] })
      return
    case 8: {
      if (editor.children.length > 1) {
        const from = rng.int(editor.children.length)
        const to = rng.int(editor.children.length)
        if (from !== to) {
          Transforms.moveNodes(editor, { at: [from], to: [to] })
        }
      }
      return
    }
    case 9:
      if (rng.next() < 0.5) {
        Transforms.insertNodes(editor, paragraph(rng.pick(['New', 'More text', ''])), { at: [rng.int(editor.children.length + 1)] })
      } else if (editor.children.length > 1) {
        Transforms.removeNodes(editor, { at: [rng.int(editor.children.length)] })
      }
      return
  }
}

// A plugin's normalizer that removes an empty paragraph, as many editors have:
// what it removes in its own editor is that editor's change, sent like any other
function deletesEmptyParagraphs(editor: Editor) {
  const { normalizeNode } = editor
  editor.normalizeNode = (entry, options) => {
    const [node, path] = entry
    if (path.length === 1 && Element.isElement(node) && node.class === 'text' && editor.children.length > 1 &&
      Node.string(node) === '' && !node.children.some((child) => Element.isElement(child))) {
      Transforms.removeNodes(editor, { at: path })
      return
    }
    normalizeNode(entry, options)
  }
}

function paragraph(text: string): SlateElement {
  return { id: newId(), type: 'core/text', class: 'text', children: [{ text }] }
}

describe('an empty properties', () => {
  it('is no properties, in the comparison and in hashes', () => {
    const doc = new Y.Doc()
    const field = doc.get('body')
    const block = { id: 'e', type: 'core/text', class: 'text', properties: {}, children: [{ text: 'Plain' }] } as SlateElement
    seedField(field, [block])
    const editor = makeEditor()
    const binding = bindField(editor, field)
    Transforms.insertNodes(editor, { ...block, id: 'f' } as SlateElement, { at: [1] })
    expect(binding.check()).toBe(true)
    expect(hashNode(toSlateValue(field)[0])).toBe(hashNode(block))
  })
})

describe('an editor of your own', () => {
  it('bound after its plugins, at the place prepareBinding kept: the field gets what they make', () => {
    const { field } = seeded()
    const editor = createEditor()
    prepareBinding(editor)
    // A plugin that changes what is typed, as it is applied
    const { apply } = editor
    editor.apply = (op) => apply(op.type === 'insert_text' ? { ...op, text: op.text.toUpperCase() } : op)
    bindField(editor, field)
    Transforms.insertText(editor, 'x', { at: Editor.start(editor, [0]) })
    expect(Node.string(toSlateValue(field)[0])).toBe(Node.string(editor.children[0]))
    expect(Node.string(editor.children[0]).startsWith('X')).toBe(true)
  })
})

describe('undo in a shared editor', () => {
  it('puts the selection back where it was before the change, and redo where it was at the undo', () => {
    const { field } = seeded()
    const editor = makeEditor()
    bindField(editor, field)
    const end = Editor.end(editor, [0])
    Transforms.select(editor, end)
    Transforms.insertText(editor, ' more')
    // The person goes elsewhere, then undoes
    const elsewhere = Editor.start(editor, [1])
    Transforms.select(editor, elsewhere)
    editor.undo()
    expect(editor.selection).toEqual({ anchor: end, focus: end })
    Transforms.select(editor, Editor.start(editor, [2]))
    editor.redo()
    expect(editor.selection).toEqual({ anchor: elsewhere, focus: elsewhere })
  })
})

describe('others’ formatting and an editor composing', () => {
  const paragraph = (id: string, text: string) =>
    ({ id, type: 'base/text', class: 'text', children: [{ text }] }) as unknown as SlateElement

  function two(options: { isComposing?: () => boolean } = {}) {
    const one = new Y.Doc()
    seedField(one.get('f'), [paragraph('a', 'The old harbour'), paragraph('b', 'Two')])
    const other = new Y.Doc()
    Y.applyUpdate(other, Y.encodeStateAsUpdate(one))
    const writer = makeEditor()
    bindField(writer, one.get('f'))
    const reader = makeEditor()
    bindField(reader, other.get('f'), options)
    const send = () => Y.applyUpdate(other, Y.encodeStateAsUpdate(one, Y.encodeStateVector(other)))
    const back = () => Y.applyUpdate(one, Y.encodeStateAsUpdate(other, Y.encodeStateVector(one)))
    return { one, other, writer, reader, send, back }
  }

  it('formats the leaves in place: nothing is replaced, and the caret keeps its character', () => {
    const { writer, reader, send } = two()
    Transforms.select(reader, { path: [0, 0], offset: 14 })
    const types: string[] = []
    const { apply } = reader
    reader.apply = (op) => {
      types.push(op.type)
      apply(op)
    }
    Transforms.setNodes(writer, { bold: true } as Partial<Text>,
      { at: { anchor: { path: [0, 0], offset: 4 }, focus: { path: [0, 0], offset: 7 } }, match: Text.isText, split: true })
    send()
    expect(types).not.toContain('remove_node')
    expect(types).not.toContain('insert_node')
    expect(comparable(blocksOf(reader.children))).toBe(comparable(blocksOf(writer.children)))
    // 'r' of harbour: in the last leaf now, at the same character
    const point = reader.selection!.anchor
    expect(Node.string(Node.get(reader, point.path)).slice(point.offset, point.offset + 1)).toBe('r')
  })

  it('holds others’ changes while composing, and an operation made meanwhile lands where it was meant', () => {
    let composing = true
    const { one, other, writer, reader, send, back } = two({ isComposing: () => composing })
    Transforms.insertText(writer, 'Cold. ', { at: { path: [0, 0], offset: 0 } })
    send()
    // Held: the composition goes on undisturbed
    expect(Node.string(reader.children[0])).toBe('The old harbour')
    // The composition ends with its text, at the end of what the reader saw
    composing = false
    Transforms.insertText(reader, ' at dusk', { at: { path: [0, 0], offset: 15 } })
    back()
    expect(Node.string(reader.children[0])).toBe('Cold. The old harbour at dusk')
    expect(toSlateValue(other.get('f'))).toEqual(toSlateValue(one.get('f')))
  })
})

describe('Enter in a paragraph someone is typing in', () => {
  it('keeps the larger half as it is: what is typed there at the same time stays there', () => {
    const one = new Y.Doc()
    seedField(one.get('f'), [{ id: 'p', type: 'base/text', class: 'text', children: [{ text: 'Short. A much longer second half' }] }] as never)
    const other = new Y.Doc()
    Y.applyUpdate(other, Y.encodeStateAsUpdate(one))
    const a = makeEditor()
    bindField(a, one.get('f'))
    const b = makeEditor()
    bindField(b, other.get('f'))
    // At once: a presses Enter after "Short. ", b types near the end
    Transforms.splitNodes(a, { at: { path: [0, 0], offset: 7 } })
    Transforms.insertText(b, ' of it', { at: Editor.end(b, [0]) })
    Y.applyUpdate(other, Y.encodeStateAsUpdate(one, Y.encodeStateVector(other)))
    Y.applyUpdate(one, Y.encodeStateAsUpdate(other, Y.encodeStateVector(one)))
    expect(a.children.map((block) => Node.string(block))).toEqual(['Short. ', 'A much longer second half of it'])
    expect(b.children.map((block) => Node.string(block))).toEqual(['Short. ', 'A much longer second half of it'])
    expect((a.children[0] as SlateElement).id).toBe('p')
  })
})

describe('properties', () => {
  it('keep JSON as it is, through the field and to another editor', () => {
    const one = new Y.Doc()
    const crop = { x: 0.1, y: 0, w: 0.8, h: 1, marks: [1, 2] }
    seedField(one.get('f'), [{ id: 'i', type: 'base/text', class: 'text', properties: { crop }, children: [{ text: 'Pic' }] }] as never)
    const other = new Y.Doc()
    Y.applyUpdate(other, Y.encodeStateAsUpdate(one))
    const a = makeEditor()
    bindField(a, one.get('f'))
    const b = makeEditor()
    bindField(b, other.get('f'))
    Transforms.setNodes(a, { properties: { crop: { ...crop, w: 0.5 } } } as never, { at: [0] })
    Y.applyUpdate(other, Y.encodeStateAsUpdate(one, Y.encodeStateVector(other)))
    expect((b.children[0] as unknown as { properties: unknown }).properties).toEqual({ crop: { ...crop, w: 0.5 } })
  })
})

describe('an undo given to a binding', () => {
  it('outlives the binding: bound again, what was typed can still be undone', () => {
    const { field } = seeded()
    const editor = makeEditor()
    const origin = { textbit: 'mine' }
    const undo = new Y.UndoManager(field, { trackedOrigins: new Set([origin]) })
    const first = bindField(editor, field, { origin, undoManager: undo })
    const before = toSlateValue(field)
    Transforms.insertText(editor, 'Cold. ', { at: { path: [0, 0], offset: 0 } })
    first.release()
    bindField(editor, field, { origin, undoManager: undo })
    editor.undo()
    expect(toSlateValue(field)).toEqual(before)
  })
})
