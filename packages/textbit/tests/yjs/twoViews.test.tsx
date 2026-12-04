// Two editors of one field in one page, as two views of a document: one
// person, one awareness, and the cursor shown is the focused editor's
import { act, fireEvent, render } from '@testing-library/react'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import * as Y from '@y/y'
import { Awareness } from '@y/protocols/awareness'
import { ReactEditor, useSlateStatic } from 'slate-react'
import { Editor, Transforms, type Element } from 'slate'
import { seedField } from '../../lib/yjs'
import { cursorState } from '../../lib/yjs/cursors'
import { TextbitRoot } from '../../lib/components/TextbitRoot'
import { TextbitEditable } from '../../lib/components/TextbitEditable/TextbitEditable'
import { basicEditorContent } from '../_fixtures'

// slate-react only handles focus whose target is editable, which it checks
// with isContentEditable. jsdom does not implement it.
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'isContentEditable', {
    configurable: true,
    get(this: HTMLElement) {
      return this.closest('[contenteditable]')?.getAttribute('contenteditable') === 'true'
    }
  })
})

afterAll(() => {
  delete (HTMLElement.prototype as { isContentEditable?: boolean }).isContentEditable
})

function twoViews() {
  const doc = new Y.Doc()
  const field = doc.get('body')
  seedField(field, basicEditorContent as Element[])
  const awareness = new Awareness(doc)
  const editors: Record<string, Editor> = {}
  const Probe = ({ name }: { name: string }) => {
    editors[name] = useSlateStatic()
    return null
  }
  const view = (name: string) => (
    <TextbitRoot key={name} value={field} awareness={awareness} cursor={{ data: { name: 'Ann' } }}>
      <TextbitEditable aria-label={name} />
      <Probe name={name} />
    </TextbitRoot>
  )
  const page = (names = ['a', 'b']) => <>{names.map((name) => view(name))}</>
  const rendered = render(page())
  const shown = () => JSON.stringify(awareness.getLocalState()?.selection ?? null)
  const cursorOf = (name: string) => {
    return JSON.stringify(cursorState(editors[name], editors[name].selection))
  }
  // jsdom gives a contenteditable no focus events: they are sent here, after
  // slate-react's own focus, and then the selection the caret makes there
  const focus = async (name: string, at?: Parameters<typeof Transforms.select>[1]) => {
    await act(async () => {
      ReactEditor.focus(editors[name])
      fireEvent.focus(ReactEditor.toDOMNode(editors[name], editors[name]))
      if (at) {
        Transforms.select(editors[name], at)
      }
      await Promise.resolve()
    })
  }
  const blur = async (name: string) => {
    await act(async () => {
      ReactEditor.blur(editors[name])
      fireEvent.blur(ReactEditor.toDOMNode(editors[name], editors[name]))
      await Promise.resolve()
    })
  }
  return { rendered, editors, page, shown, cursorOf, focus, blur }
}

describe('two editors of one field on one awareness', () => {
  test('shows the focused editor’s cursor; the other, blurred or moved, leaves it', async () => {
    const { editors, shown, cursorOf, focus, blur } = twoViews()
    await focus('a', Editor.start(editors.a, [0]))
    expect(shown()).toBe(cursorOf('a'))

    await focus('b', Editor.end(editors.b, [0]))
    await blur('a')
    expect(ReactEditor.isFocused(editors.a)).toBe(false)
    expect(shown()).toBe(cursorOf('b'))

    // Moved without focus, as a remote change or a program does
    await act(async () => {
      Transforms.select(editors.a, Editor.end(editors.a, []))
      await Promise.resolve()
    })
    expect(shown()).toBe(cursorOf('b'))
    await act(async () => {
      Transforms.deselect(editors.a)
      await Promise.resolve()
    })
    expect(shown()).toBe(cursorOf('b'))
  })

  test('shows an editor’s cursor again when it gets focus back with its selection', async () => {
    const { editors, shown, cursorOf, focus, blur } = twoViews()
    await focus('a', Editor.start(editors.a, [0]))
    await blur('a')
    await focus('b', Editor.end(editors.b, [0]))
    await blur('b')
    expect(shown()).toBe(cursorOf('b'))
    await focus('a')
    expect(shown()).toBe(cursorOf('a'))
  })

  test('an editor that goes leaves the other’s cursor, both at one place', async () => {
    const { rendered, editors, page, shown, cursorOf, focus, blur } = twoViews()
    await focus('a', Editor.start(editors.a, [0]))
    await blur('a')
    await focus('b', Editor.start(editors.b, [0]))
    expect(cursorOf('b')).toBe(cursorOf('a'))
    // The same cursor, but 'b' wrote it last: 'a' going takes nothing with it
    rendered.rerender(page(['b']))
    expect(shown()).toBe(cursorOf('b'))
    rendered.rerender(page([]))
    expect(shown()).toBe('null')
  })
})
