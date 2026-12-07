// Ids from the host, through Textbit.Root
import { renderHook } from '@testing-library/react'
import { describe, expect, test } from 'vitest'
import { useSlateStatic } from 'slate-react'
import { Editor, Transforms } from 'slate'
import type { PropsWithChildren } from 'react'
import { TextbitRoot } from '../lib/components/TextbitRoot'
import { TextbitEditable } from '../lib/components/TextbitEditable/TextbitEditable'

describe('Textbit.Root newId', () => {
  test('makes the ids of the editor it holds', () => {
    let n = 0
    const newId = () => `n${++n}`
    const wrapper = ({ children }: PropsWithChildren) => (
      <TextbitRoot value={'One\nTwo'} newId={newId}>
        <TextbitEditable>{children}</TextbitEditable>
      </TextbitRoot>
    )
    const { result: { current: editor } } = renderHook(() => useSlateStatic(), { wrapper })
    Transforms.select(editor, Editor.end(editor, [1]))
    editor.insertBreak()
    expect(editor.children.map((node) => (node as { id?: string }).id))
      .toEqual(['n1', 'n2', 'n3'])
  })
})
