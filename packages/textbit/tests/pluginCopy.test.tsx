import { describe, test, expect, vi, beforeAll, afterEach } from 'vitest'
import { act, createEvent, fireEvent, render } from '@testing-library/react'
import { Editor, Element, Node, Range, Transforms, type Descendant, type Point } from 'slate'
import { useSlateStatic } from 'slate-react'
import { TextbitRoot } from '../lib/components/TextbitRoot'
import { TextbitEditable } from '../lib/components/TextbitEditable/TextbitEditable'
import { Text } from '../lib/plugins/Text'
import { TEXTBIT_TYPES_FORMAT } from '../lib/utils/clipboard'
import type { CopyFunction, Plugin } from '../lib/types'

// slate-react only handles events on editable targets, checked with
// isContentEditable, which jsdom does not implement
Object.defineProperty(HTMLElement.prototype, 'isContentEditable', {
  configurable: true,
  get(this: HTMLElement) {
    return this.closest('[contenteditable]')?.getAttribute('contenteditable') === 'true'
  }
})

// The shared setup stubs window.getSelection; copying needs jsdom's own
beforeAll(() => {
  window.getSelection = () => document.getSelection()
})

// Copy and cut then use editor.selection
afterEach(() => {
  window.getSelection()?.removeAllRanges()
})

/**
 * A copy of part of a segment becomes a quote: the segment's id, and the
 * times of the first and last character copied, a second a character.
 */
const quoteOf: CopyFunction = (editor, range) => {
  const entry = Editor.above<Element>(editor, {
    at: range,
    match: (n) => Element.isElement(n) && n.type === 'test/segment'
  })
  if (!entry) {
    return undefined
  }
  const [segment, path] = entry
  const [start] = Range.edges(range)
  const from = Editor.string(editor, { anchor: Editor.start(editor, path), focus: start }).length
  const text = Editor.string(editor, range)
  const base = Number(segment.properties?.start ?? 0)
  return [{
    id: 'quote',
    type: 'test/quote',
    class: 'block',
    properties: { source: segment.id, start: base + from, end: base + from + text.length },
    children: [
      { id: 'quote-play', type: 'test/quote/play', class: 'void', children: [{ text: '' }] },
      { id: 'quote-text', type: 'test/quote/text', class: 'text', children: [{ text }] }
    ]
  }]
}

const Segment = (copy?: CopyFunction): Plugin => ({
  class: 'text',
  name: 'test/segment',
  element: { class: 'text' },
  copy,
  view: { components: { 'test/segment': { component: ({ children }) => <p>{children}</p> } } }
})

// A quote with a button to play it, and its text
const Quote = (copy?: CopyFunction): Plugin => ({
  class: 'block',
  name: 'test/quote',
  element: {
    class: 'block',
    children: [{ type: 'play', class: 'void' }, { type: 'text', class: 'text' }]
  },
  copy,
  view: {
    components: {
      'test/quote': { component: ({ children }) => <figure>{children}</figure> },
      'test/quote/play': {
        component: ({ children }) => <><span contentEditable={false}>Play</span>{children}</>
      },
      'test/quote/text': { component: ({ children }) => <q>{children}</q> }
    }
  }
})

// A term in a segment's text
const Term = (copy?: CopyFunction): Plugin => ({
  class: 'inline',
  name: 'test/term',
  element: { class: 'inline' },
  copy,
  view: { components: { 'test/term': { component: ({ children }) => <dfn>{children}</dfn> } } }
})

const segment = (id: string, start: number, text: string): Descendant => ({
  id, type: 'test/segment', class: 'text', properties: { start }, children: [{ text }]
})
const p = (id: string, text: string): Descendant => ({
  id, type: 'base/text', class: 'text', properties: {}, children: [{ text }]
})

const transcript = (): Descendant[] => [
  p('p0', 'Intro text'),
  segment('s1', 100, 'Hello there world'),
  segment('s2', 200, 'Second one')
]

interface SetupOptions {
  /** The segment's hook: quoteOf unless given, none when null */
  copy?: CopyFunction | null
  quoteCopy?: CopyFunction
  termCopy?: CopyFunction
  value?: Descendant[]
}

function setup(options: SetupOptions = {}) {
  let editor: Editor | undefined
  function Capture() {
    editor = useSlateStatic()
    return null
  }
  const copy = options.copy === null ? undefined : options.copy ?? quoteOf
  const { container } = render(
    <TextbitRoot
      value={options.value ?? transcript()}
      onChange={() => {}}
      plugins={[Text(), Segment(copy), Quote(options.quoteCopy), Term(options.termCopy)]}
    >
      <TextbitEditable><Capture /></TextbitEditable>
    </TextbitRoot>
  )
  const element = (id: string) => {
    return container.querySelector<HTMLElement>(`[data-id="${id}"][data-slate-node="element"]`)!
  }
  return { editor: editor!, element }
}

/** A clipboard, or a drag's data, to write to and read from */
function transfer() {
  const data = new Map<string, string>()
  return {
    data,
    transfer: {
      get types() { return [...data.keys()] },
      setData: (format: string, value: string) => { data.set(format, value) },
      getData: (format: string) => data.get(format) ?? '',
      clearData: () => data.clear(),
      items: [],
      files: []
    } as unknown as DataTransfer
  }
}

/** Select, then copy or cut from the element, as the browser does */
function send(
  kind: 'copy' | 'cut',
  setupResult: ReturnType<typeof setup>,
  anchor: Point,
  focus: Point,
  at: string
) {
  const { editor, element } = setupResult
  act(() => Transforms.select(editor, { anchor, focus }))
  const { data, transfer: dataTransfer } = transfer()
  const target = element(at).querySelector('[data-slate-string]')!
  const event = createEvent[kind](target, { clipboardData: dataTransfer })
  act(() => {
    fireEvent(target, event)
  })
  return { data, transfer: dataTransfer }
}

const decode = (data: Map<string, string>): Descendant[] => {
  return JSON.parse(decodeURIComponent(window.atob(data.get('application/x-slate-fragment')!)))
}

const inS1 = (offset: number): Point => ({ path: [1, 0], offset })
const inS2 = (offset: number): Point => ({ path: [2, 0], offset })

const quote = {
  type: 'test/quote',
  class: 'block',
  properties: { source: 's1', start: 106, end: 111 },
  children: [
    { type: 'test/quote/play', class: 'void', children: [{ text: '' }] },
    { type: 'test/quote/text', class: 'text', children: [{ text: 'there' }] }
  ]
}
const copiedQuote = {
  ...quote,
  id: 'quote',
  children: [
    { ...quote.children[0], id: 'quote-play' },
    { ...quote.children[1], id: 'quote-text' }
  ]
}

describe('a plugin shapes what is copied from its element', () => {
  test('copy: the plugin\'s element, with properties from the range', () => {
    const { data } = send('copy', setup(), inS1(6), inS1(11), 's1')
    expect(decode(data)).toEqual([copiedQuote])
  })

  test('a backward range gives the same', () => {
    const { data } = send('copy', setup(), inS1(11), inS1(6), 's1')
    expect(decode(data)).toEqual([copiedQuote])
  })

  test('plain text and HTML are the plugin\'s fragment, the HTML carrying it', () => {
    const { data } = send('copy', setup(), inS1(6), inS1(11), 's1')
    expect(data.get('text/plain')).toBe('there')
    const html = data.get('text/html')!
    const encoded = data.get('application/x-slate-fragment')!
    expect(html).toBe(`<div data-slate-fragment="${encoded}"><p>there</p></div>`)
    expect(JSON.parse(data.get(TEXTBIT_TYPES_FORMAT)!)).toContain('test/quote')
  })

  test('the hook gets the editor and the selected range', () => {
    const copy = vi.fn<CopyFunction>(() => undefined)
    const result = setup({ copy })
    send('copy', result, inS1(6), inS1(11), 's1')
    expect(copy).toHaveBeenCalledTimes(1)
    expect(copy.mock.calls[0][0]).toBe(result.editor)
    expect(copy.mock.calls[0][1]).toEqual({ anchor: inS1(6), focus: inS1(11) })
  })

  test('cut: the source loses the range, the clipboard has the plugin\'s fragment', () => {
    const result = setup()
    const { data } = send('cut', result, inS1(6), inS1(11), 's1')
    expect(decode(data)).toEqual([copiedQuote])
    expect(Node.string(result.editor.children[1])).toBe('Hello  world')
    expect((result.editor.children[1] as Element).type).toBe('test/segment')
  })

  // A drag from text in an element never starts in the editable: each block
  // stops it, see Droppable. slate-react asks for a drag's data the same way.
  test('drag: the dragged data is the plugin\'s fragment', () => {
    const { editor } = setup()
    act(() => Transforms.select(editor, { anchor: inS1(6), focus: inS1(11) }))
    const { data, transfer: dragged } = transfer()
    act(() => editor.setFragmentData(dragged, 'drag'))
    expect(decode(data)).toEqual([copiedQuote])
    expect(data.get('text/plain')).toBe('there')
  })

  test('pasting it into another editor gives the plugin\'s element', () => {
    const { transfer: copied } = send('copy', setup(), inS1(6), inS1(11), 's1')
    const target = setup({ value: [p('t', 'Start'), p('u', 'End')] }).editor
    act(() => Transforms.select(target, Editor.end(target, [0])))
    act(() => target.insertData(copied))

    const pasted = target.children.find((n) => (n as Element).type === 'test/quote')
    expect(pasted).toMatchObject(quote)
  })
})

describe('the innermost element holding the range is asked', () => {
  const withTerm = (): Descendant[] => [
    p('p0', 'Intro text'),
    {
      id: 's1', type: 'test/segment', class: 'text', properties: { start: 100 }, children: [
        { text: 'Say ' },
        { id: 't1', type: 'test/term', class: 'inline', children: [{ text: 'lexicon' }] },
        { text: ' twice' }
      ]
    }
  ]
  const termText = (offset: number): Point => ({ path: [1, 1, 0], offset })

  test('a range inside an inline whose plugin has a hook: the inline\'s', () => {
    const copy = vi.fn<CopyFunction>(quoteOf)
    const termCopy = vi.fn<CopyFunction>(() => [p('term', 'TERM')])
    const result = setup({ copy, termCopy, value: withTerm() })
    const { data } = send('copy', result, termText(1), termText(4), 't1')
    expect(termCopy).toHaveBeenCalledTimes(1)
    expect(copy).not.toHaveBeenCalled()
    expect(data.get('text/plain')).toBe('TERM')
  })

  test('a range from the text around it into the inline: the segment\'s', () => {
    const copy = vi.fn<CopyFunction>(quoteOf)
    const termCopy = vi.fn<CopyFunction>(() => [p('term', 'TERM')])
    const result = setup({ copy, termCopy, value: withTerm() })
    send('copy', result, { path: [1, 0], offset: 1 }, termText(4), 's1')
    expect(copy).toHaveBeenCalledTimes(1)
    expect(termCopy).not.toHaveBeenCalled()
  })

  test('an inline without a hook leaves it to the segment around it', () => {
    const copy = vi.fn<CopyFunction>(quoteOf)
    const result = setup({ copy, value: withTerm() })
    send('copy', result, termText(1), termText(4), 't1')
    expect(copy).toHaveBeenCalledTimes(1)
  })

  test('a range in a child of the plugin\'s element: the plugin\'s', () => {
    const quoteCopy = vi.fn<CopyFunction>(() => [p('again', 'Again')])
    const value = [p('p0', 'Intro text'), { ...copiedQuote }] as Descendant[]
    const result = setup({ quoteCopy, value })
    const inText = (offset: number): Point => ({ path: [1, 1, 0], offset })
    const { data } = send('copy', result, inText(1), inText(3), 'quote-text')
    expect(quoteCopy).toHaveBeenCalledTimes(1)
    expect(data.get('text/plain')).toBe('Again')
  })
})

describe('left to core', () => {
  /** Every format written, by the editor with the hook and one without */
  function both(anchor: Point, focus: Point, at: string, copy?: CopyFunction) {
    const hooked = send('copy', setup({ copy }), anchor, focus, at).data
    const plain = send('copy', setup({ copy: null }), anchor, focus, at).data
    return { hooked: Object.fromEntries(hooked), plain: Object.fromEntries(plain) }
  }

  test('a range across two segments', () => {
    const copy = vi.fn<CopyFunction>(quoteOf)
    const { hooked, plain } = both(inS1(6), inS2(3), 's1', copy)
    expect(copy).not.toHaveBeenCalled()
    expect(hooked).toEqual(plain)
    expect(hooked['text/plain']).toContain('there world')
  })

  test('a range partly outside the segment', () => {
    const copy = vi.fn<CopyFunction>(quoteOf)
    const { hooked, plain } = both({ path: [0, 0], offset: 6 }, inS1(5), 's1', copy)
    expect(copy).not.toHaveBeenCalled()
    expect(hooked).toEqual(plain)
  })

  test('a hook returning undefined: every format as without the hook', () => {
    const copy = vi.fn<CopyFunction>(() => undefined)
    const { hooked, plain } = both(inS1(6), inS1(11), 's1', copy)
    expect(copy).toHaveBeenCalledTimes(1)
    expect(hooked).toEqual(plain)
    expect(hooked['text/plain']).toBe('there')
    expect((decode(new Map(Object.entries(hooked)))[0] as Element).type).toBe('test/segment')
  })

  test('plain text copied from a paragraph is unchanged', () => {
    const copy = vi.fn<CopyFunction>(quoteOf)
    const inP0 = (offset: number): Point => ({ path: [0, 0], offset })
    const { hooked, plain } = both(inP0(0), inP0(5), 'p0', copy)
    expect(copy).not.toHaveBeenCalled()
    expect(hooked).toEqual(plain)
    expect(hooked['text/plain']).toBe('Intro')
  })
})
