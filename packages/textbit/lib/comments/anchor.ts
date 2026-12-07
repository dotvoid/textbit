// Anchors: a range of text as something that survives edits, and back. A
// shared editor stores Y.js relative positions, which follow the text; every
// editor also stores the quote within its block, which serves where positions
// cannot, such as a document restored from JSON.
import * as Y from '@y/y'
import { Editor, Element, Node, Path, Point, Range, Text } from 'slate'
import { sharedOf } from '../yjs/binding'
import { pointToRelativePosition, relativePositionToPoint } from '../yjs/positions'
import type { CommentAnchor } from './types'

/** How much text either side of a quote is kept to tell occurrences apart */
const CONTEXT = 32

/**
 * A range of an editor as a comment anchor; nothing for a collapsed range or
 * one outside the text
 */
export function commentAnchor(editor: Editor, range: Range): CommentAnchor | undefined {
  if (Range.isCollapsed(range)) {
    return undefined
  }
  const [start, end] = Range.edges(range)
  let quote: string
  try {
    quote = Editor.string(editor, { anchor: start, focus: end })
  } catch {
    return undefined
  }
  if (!quote) {
    return undefined
  }

  const anchor: CommentAnchor = { quote }
  const place = placeOf(editor, start)
  if (place) {
    const { node, offset } = place
    const text = Node.string(node)
    anchor.block = place.block
    anchor.offset = offset
    anchor.prefix = text.slice(Math.max(0, offset - CONTEXT), offset)
    if (text.slice(offset, offset + quote.length) === quote) {
      anchor.suffix = text.slice(offset + quote.length, offset + quote.length + CONTEXT)
    }
  }

  // Typing at either edge stays outside the range: the start sticks to the
  // character after it, the end to the one before
  const startPosition = pointToRelativePosition(editor, start, 0)
  const endPosition = pointToRelativePosition(editor, end, -1)
  if (startPosition && endPosition) {
    anchor.start = toBase64(Y.encodeRelativePosition(startPosition))
    anchor.end = toBase64(Y.encodeRelativePosition(endPosition))
  }
  return anchor
}

/**
 * Where an anchor is in an editor now; nothing when its text is gone, so the
 * comment is detached. Relative positions first, where the editor is shared;
 * then the quote, within its block.
 */
export function resolveAnchor(editor: Editor, anchor: CommentAnchor): Range | undefined {
  if (anchor.start && anchor.end && sharedOf(editor)) {
    const start = toPoint(editor, anchor.start)
    const end = toPoint(editor, anchor.end)
    if (start && end) {
      const range = { anchor: start, focus: end }
      // Found, but everything in it deleted: detached, not somewhere else
      return Point.compare(start, end) >= 0 ? undefined : range
    }
  }
  return findQuote(editor, anchor)
}

/**
 * Where an anchor is: the block it starts in and the offset there, and the
 * block it ends in and the offset there. A block is the innermost element with
 * an id that is not inline; an offset counts the characters of its text before
 * the point, as `Editor.string` gives them. The same as `block` and `offset` in
 * a comment anchor.
 */
export interface AnchorRange {
  /** The id of the block the range starts in */
  block: string
  /** Where it starts in that block's text */
  start: number
  /** The id of the block it ends in; the same as `block` within one block */
  endBlock: string
  /** Where it ends in that block's text */
  end: number
}

/**
 * Where each anchor is now, as blocks and offsets, by its thread's id: for a
 * server that writes anchors into a format of its own. Found as
 * `resolveAnchor` finds them, so the same as in a browser editor. A thread
 * whose text is gone is not in the result.
 */
export function anchorRanges(
  editor: Editor,
  threads: ReadonlyArray<{ id: string, anchor: CommentAnchor }>
): Partial<Record<string, AnchorRange>> {
  const ranges: Partial<Record<string, AnchorRange>> = {}
  for (const { id, anchor } of threads) {
    const range = resolveAnchor(editor, anchor)
    if (!range) {
      continue
    }
    const [start, end] = Range.edges(range)
    const from = placeOf(editor, start)
    const to = placeOf(editor, end)
    if (from && to) {
      ranges[id] = { block: from.block, start: from.offset, endBlock: to.block, end: to.offset }
    }
  }
  return ranges
}

// A point as its block, the block's id and the offset in the block's text
function placeOf(editor: Editor, point: Point) {
  const entry = blockAt(editor, point)
  if (!entry) {
    return undefined
  }
  const [node, path] = entry
  const offset = Editor.string(editor, { anchor: Editor.start(editor, path), focus: point }).length
  return { node, block: node.id as string, offset }
}

function toPoint(editor: Editor, encoded: string): Point | undefined {
  try {
    return relativePositionToPoint(editor, Y.decodeRelativePosition(fromBase64(encoded)))
  } catch {
    return undefined
  }
}

// The quote from its block: the occurrence with the same text around it, or
// the one nearest where it was. With the text around it known, one side at
// least must still match: another occurrence elsewhere is other text, and a
// comment never moves to it. A quote that went on into the blocks after its
// own, as a selection across blocks does, is found there too. Not in its
// block, it is looked for in the few blocks after it: where the end of a
// paragraph goes when someone presses Enter before the quote.
function findQuote(editor: Editor, anchor: CommentAnchor): Range | undefined {
  if (!anchor.quote || !anchor.block) {
    return undefined
  }
  const [entry] = Editor.nodes(editor, {
    at: [],
    match: (n) => Element.isElement(n) && n.id === anchor.block
  })
  if (!entry) {
    return undefined
  }
  const [, path] = entry
  const own = quoteIn(editor, path, anchor, anchor.offset ?? 0)
  if (own) {
    return own
  }
  let next = path
  for (let k = 0; k < FOLLOWING_BLOCKS; k++) {
    next = Path.next(next)
    if (!Node.has(editor, next)) {
      return undefined
    }
    const found = quoteIn(editor, next, anchor, 0)
    if (found) {
      return found
    }
  }
  return undefined
}

/** How many blocks after its own a quote is looked for in */
const FOLLOWING_BLOCKS = 5

// The quote in one block, starting there: the best occurrence by the text
// around it, then by how near it is to `wanted`
function quoteIn(editor: Editor, path: Path, anchor: CommentAnchor, wanted: number): Range | undefined {
  const quote = anchor.quote!
  const text = Node.string(Node.get(editor, path))
  // From the start of the block on, as Editor.string joins blocks: with nothing between
  const onwards = Editor.string(editor,
    { anchor: Editor.start(editor, path), focus: Editor.end(editor, []) })
  const found: number[] = []
  let at = onwards.indexOf(quote)
  while (at !== -1 && at < text.length) {
    found.push(at)
    at = onwards.indexOf(quote, at + 1)
  }
  if (!found.length) {
    return undefined
  }
  // An empty side is the edge of the block, not any text at all
  const sides = (at: number) => {
    const end = at + quote.length
    const { prefix, suffix } = anchor
    return {
      before: prefix !== undefined && (prefix === '' ? at === 0 : text.slice(0, at).endsWith(prefix)),
      after: suffix !== undefined && end <= text.length &&
        (suffix === '' ? end === text.length : text.slice(end).startsWith(suffix))
    }
  }
  const score = (at: number) => {
    const { before, after } = sides(at)
    return (before ? 0 : 1) + (after ? 0 : 1)
  }
  const context = anchor.prefix !== undefined || anchor.suffix !== undefined
  const candidates = context ? found.filter((at) => sides(at).before || sides(at).after) : found
  if (!candidates.length) {
    return undefined
  }
  const best = candidates.reduce((a, b) => {
    const order = score(a) - score(b)
    return order < 0 || (order === 0 && Math.abs(a - wanted) <= Math.abs(b - wanted)) ? a : b
  })
  const start = pointFrom(editor, path, best)
  const end = pointFrom(editor, path, best + quote.length)
  return start && end ? { anchor: start, focus: end } : undefined
}

// The lowest element with an id around a point: the block a quote is kept in
function blockAt(editor: Editor, point: Point) {
  const [entry] = Editor.nodes(editor, {
    at: point,
    mode: 'lowest',
    match: (n) => Element.isElement(n) && typeof n.id === 'string' && !Editor.isInline(editor, n)
  })
  return entry as [Element, Path] | undefined
}

// A point some characters on from the start of an element, into the blocks after it
function pointFrom(editor: Editor, path: Path, offset: number): Point | undefined {
  let start = 0
  let last: Point | undefined
  for (const [text, at] of Node.texts(editor, { from: Editor.first(editor, path)[1] })) {
    const length = (text as Text).text.length
    if (offset <= start + length) {
      return { path: at, offset: offset - start }
    }
    start += length
    last = { path: at, offset: length }
  }
  return offset === start ? last : undefined
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary)
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}
