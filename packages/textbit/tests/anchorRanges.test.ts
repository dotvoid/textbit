import { describe, expect, test } from 'vitest'
import * as Y from '@y/y'
import { Editor, Element, Range, Transforms, type Descendant, type Point } from 'slate'
import {
  anchorRanges,
  commentAnchor,
  createTextbitEditor,
  resolveAnchor,
  seedField,
  sharedOf,
  type TBAnchorRange
} from '../lib/headless'

const text = 'The harbour in winter, and the harbour asleep.'
const doc = (): Descendant[] => [
  { id: 'p1', type: 'base/text', class: 'text', properties: {}, children: [{ text }] },
  { id: 'p2', type: 'base/text', class: 'text', properties: {}, children: [{ text: 'Boats.' }] }
]

const second = { anchor: { path: [0, 0], offset: 31 }, focus: { path: [0, 0], offset: 38 } }
const across = { anchor: { path: [0, 0], offset: 39 }, focus: { path: [1, 0], offset: 5 } }

// A range as blocks and offsets, worked out apart from anchorRanges: the top
// level block's id and the characters of its text before each edge
function asPlace(editor: Editor, range: Range): TBAnchorRange {
  const [start, end] = Range.edges(range)
  const at = (point: Point) => {
    const path = [point.path[0]]
    const [node] = Editor.node(editor, path)
    const offset = Editor.string(editor, { anchor: Editor.start(editor, path), focus: point }).length
    return { id: Element.isElement(node) ? node.id as string : '', offset }
  }
  const from = at(start)
  const to = at(end)
  return { block: from.id, start: from.offset, endBlock: to.id, end: to.offset }
}

describe('anchorRanges', () => {
  test('in a field rebuilt from an update, give what a bound editor resolves, after edits', () => {
    const first = new Y.Doc()
    seedField(first.get('body'), doc())
    const editor = createTextbitEditor({ shared: first.get('body') })
    const threads = [
      { id: 'one', anchor: commentAnchor(editor, second)! },
      { id: 'two', anchor: commentAnchor(editor, across)! }
    ]

    // Someone else, through Y.js updates: text before the range, and inside it
    const other = new Y.Doc()
    Y.applyUpdate(other, Y.encodeStateAsUpdate(first))
    const theirs = createTextbitEditor({ shared: other.get('body') })
    const before = Y.encodeStateVector(other)
    Transforms.insertText(theirs, 'Cold. ', { at: { path: [0, 0], offset: 0 } })
    Transforms.insertText(theirs, 'X', { at: { path: [1, 0], offset: 2 } })
    Y.applyUpdate(first, Y.encodeStateAsUpdate(other, before))

    // And here: inside the first range, so its quote is no longer in the text
    Transforms.insertText(editor, '-', { at: { path: [0, 0], offset: 40 } })
    expect(Editor.string(editor, [0])).toBe('Cold. The harbour in winter, and the har-bour asleep.')

    const rebuilt = new Y.Doc()
    Y.applyUpdate(rebuilt, Y.encodeStateAsUpdate(first))
    const server = createTextbitEditor({ shared: rebuilt.get('body') })
    const ranges = anchorRanges(server, threads)

    expect(ranges).toEqual({
      one: { block: 'p1', start: 37, endBlock: 'p1', end: 45 },
      two: { block: 'p1', start: 46, endBlock: 'p2', end: 6 }
    })
    for (const { id, anchor } of threads) {
      expect(ranges[id]).toEqual(asPlace(editor, resolveAnchor(editor, anchor)!))
    }
    sharedOf(editor)?.release()
    sharedOf(theirs)?.release()
    sharedOf(server)?.release()
  })

  test('on a plain value, find the quote', () => {
    const editor = createTextbitEditor({ value: doc() })
    const anchor = commentAnchor(editor, second)!
    expect(anchor.start).toBeUndefined()
    Transforms.insertText(editor, 'Cold. ', { at: { path: [0, 0], offset: 0 } })

    expect(anchorRanges(editor, [{ id: 'one', anchor }])).toEqual({
      one: { block: 'p1', start: 37, endBlock: 'p1', end: 44 }
    })
  })

  test('across two blocks, give the block each edge is in', () => {
    const editor = createTextbitEditor({ value: doc() })
    const anchor = commentAnchor(editor, across)!

    expect(anchorRanges(editor, [{ id: 'two', anchor }])).toEqual({
      two: { block: 'p1', start: 39, endBlock: 'p2', end: 5 }
    })
  })

  test('leave out anchors whose text is gone', () => {
    const editor = createTextbitEditor({ value: doc() })
    const boats = { anchor: { path: [1, 0], offset: 0 }, focus: { path: [1, 0], offset: 5 } }
    const kept = commentAnchor(editor, boats)!
    const gone = commentAnchor(editor, second)!
    Transforms.delete(editor, { at: second })

    const ranges = anchorRanges(editor, [{ id: 'kept', anchor: kept }, { id: 'gone', anchor: gone }])
    expect(ranges).toEqual({ kept: { block: 'p2', start: 0, endBlock: 'p2', end: 5 } })
    expect(ranges.gone).toBeUndefined()
  })

  test('in a shared field, leave out anchors whose text was deleted', () => {
    const ydoc = new Y.Doc()
    seedField(ydoc.get('body'), doc())
    const editor = createTextbitEditor({ shared: ydoc.get('body') })
    const anchor = commentAnchor(editor, second)!
    Transforms.delete(editor, { at: second })

    expect(anchorRanges(editor, [{ id: 'gone', anchor }])).toEqual({})
    sharedOf(editor)?.release()
  })
})
