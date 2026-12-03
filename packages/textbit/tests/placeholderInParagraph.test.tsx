// An empty block's placeholder, inside a plugin that renders a <p>: what it
// adds is phrasing content, so the browser keeps the page as React made it
import { afterEach, describe, expect, test, vi } from 'vitest'
import { render } from '@testing-library/react'
import type { Descendant } from 'slate'
import { TextbitRoot } from '../lib/components/TextbitRoot'
import { TextbitEditable } from '../lib/components/TextbitEditable/TextbitEditable'
import type { Plugin } from '../lib/types'

const paragraph: Plugin = {
  class: 'text',
  name: 'test/para',
  element: { class: 'text' },
  view: {
    components: {
      'test/para': { component: ({ children }) => <p>{children}</p> }
    }
  }
}

const empty = [
  { id: 'a', class: 'text', type: 'test/para', children: [{ text: '' }] }
] as Descendant[]

afterEach(() => {
  vi.restoreAllMocks()
})

describe('a placeholder in a paragraph', () => {
  test('is shown, and puts no block element inside the <p>', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { container } = render(
      <TextbitRoot value={empty} onChange={() => {}} plugins={[paragraph]}
        placeholders='single' placeholder='Write here'>
        <TextbitEditable />
      </TextbitRoot>
    )
    const shown = container.querySelector('p [data-slate-placeholder]')
    expect(shown?.textContent).toBe('Write here')
    expect(container.querySelector('p div')).toBeNull()
    const nesting = errors.mock.calls.filter((call) => /descendant|cannot contain|child of/.test(String(call[0])))
    expect(nesting).toEqual([])
  })
})
