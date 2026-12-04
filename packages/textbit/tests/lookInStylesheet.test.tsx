import { describe, test, expect, vi } from 'vitest'
import { render, act } from '@testing-library/react'
import * as Y from '@y/y'
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from '@y/protocols/awareness'
import type { Element } from 'slate'
import { seedField } from '../lib/yjs'
import { TextbitRoot } from '../lib/components/TextbitRoot'
import { TextbitEditable } from '../lib/components/TextbitEditable/TextbitEditable'
import { AgentTag } from '../lib/components/Element/AgentTag'
import { AgentRemoved } from '../lib/components/Element/AgentRemoved'
import { DropMarker } from '../lib/components/DropMarker'
import { RemoteCursorOverlay } from '../lib/components/PresenceOverlay/RemoteCursorOverlay'
import { DragstateContext, type DragStateContextInterface } from '../lib/contexts/DragStateContext'
import { AGENT_PRESENCE_FIELD } from '../lib/types/agentPresence'
import type {
  RemoteCursorPosition
} from '../lib/components/PresenceOverlay/useRemoteCursorPositions'

// What the overlay draws, without measuring a real layout
const cursors: { current: RemoteCursorPosition[] } = { current: [] }
vi.mock('../lib/components/PresenceOverlay/useRemoteCursorPositions', () => ({
  useRemoteCursorPositions: () => cursors.current
}))

// Look belongs in a stylesheet, where a host can change it; inline it can't be
const LOOK = [
  'color', 'background', 'background-color', 'font-family', 'font-size', 'font-weight',
  'line-height', 'padding', 'padding-top', 'padding-left', 'border', 'border-style',
  'border-radius', 'border-top-left-radius', 'opacity', 'outline', 'outline-style',
  'box-shadow', 'text-decoration-color'
]

function inlineLook(element: Element | HTMLElement | null): string[] {
  expect(element).not.toBeNull()
  const style = (element as HTMLElement).style
  return LOOK.filter((name) => style.getPropertyValue(name) !== '')
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

describe('core leaves its look to stylesheets', () => {
  test('an agent tag and removed text: only the agent colour, as a custom property', () => {
    const { container } = render(
      <>
        <AgentTag name='Assistant' color='rgb(0, 128, 0)' />
        <AgentTag name='Other' fading />
        <AgentRemoved text='teh' color='rgb(0, 128, 0)' />
      </>
    )
    const [tag, fading] = container.querySelectorAll<HTMLElement>('[data-tb="agent-tag"]')
    expect(inlineLook(tag)).toEqual([])
    expect(inlineLook(fading)).toEqual([])
    expect(tag.style.getPropertyValue('--tb-agent-color')).toBe('rgb(0, 128, 0)')
    expect(fading.style.getPropertyValue('--tb-agent-color')).toBe('')

    const removed = container.querySelector<HTMLElement>('[data-tb="agent-removed"]')
    expect(inlineLook(removed)).toEqual([])
    expect(removed?.style.textDecoration).toBe('line-through')
  })

  test('the marker on a block an agent writes in', async () => {
    const doc = new Y.Doc()
    const content = doc.get('body')
    seedField(content, [
      { id: 'a', type: 'base/text', class: 'text', properties: {}, children: [{ text: 'First' }] }
    ] as Element[])
    const awareness = new Awareness(doc)
    const { container } = render(
      <TextbitRoot value={content} awareness={awareness}><TextbitEditable /></TextbitRoot>
    )
    await settle()
    await act(async () => {
      const agent = new Awareness(new Y.Doc())
      agent.setLocalStateField(AGENT_PRESENCE_FIELD, {
        name: 'Assistant', color: 'rgb(0, 128, 0)', status: 'writing', blocks: ['a']
      })
      applyAwarenessUpdate(awareness, encodeAwarenessUpdate(agent, [agent.clientID]), 'test')
    })
    await settle()

    const marker = container.querySelector<HTMLElement>('[data-tb="agent-marker"]')
    expect(inlineLook(marker)).toEqual([])
    expect(marker?.style.getPropertyValue('--tb-agent-color')).toBe('rgb(0, 128, 0)')
    expect(inlineLook(container.querySelector('[data-tb="agent-label"]'))).toEqual([])
  })

  test('another person\'s caret, name and selection: geometry and their colour', () => {
    cursors.current = [{
      clientId: 2,
      data: { name: 'Anna', color: 'rgb(200, 0, 0)' },
      caret: { top: 10, left: 20, height: 18 },
      selection: [{ top: 10, left: 5, width: 15, height: 18 }]
    }]
    const { container } = render(<RemoteCursorOverlay><p>Text</p></RemoteCursorOverlay>)
    cursors.current = []

    const caret = container.querySelector<HTMLElement>('[data-tb="presence-caret"]')
    const label = container.querySelector<HTMLElement>('[data-tb="presence-label"]')
    const selection = container.querySelector<HTMLElement>('[data-tb="presence-selection"]')
    expect(inlineLook(caret)).toEqual([])
    expect(inlineLook(label)).toEqual([])
    expect(inlineLook(selection)).toEqual([])
    expect(caret?.style.getPropertyValue('--tb-presence-color')).toBe('rgb(200, 0, 0)')
    expect(selection?.style.getPropertyValue('--tb-presence-color')).toBe('rgb(200, 0, 0)')
    expect(caret?.style.top).toBe('10px')
    expect(label?.textContent).toBe('Anna')
    // Kept for hosts that style them
    expect(caret?.classList.contains('textbit-y-caret')).toBe(true)
    expect(selection?.classList.contains('textbit-y-selection')).toBe(true)
  })

  test('the drop marker, between blocks and around one', () => {
    const drag = (offset: DragStateContextInterface['offset']): DragStateContextInterface => ({
      dragOver: true,
      offset,
      onDragEnter: () => {},
      onDragLeave: () => {},
      onDrop: () => {},
      setOffset: () => {}
    })

    for (const offset of [
      { index: 1, line: { top: 40, left: 0, width: 100 } },
      { index: 1, around: { top: 0, bottom: 40, left: 0, right: 100 } }
    ]) {
      const { container, unmount } = render(
        <div style={{ position: 'relative' }}>
          <DragstateContext.Provider value={drag(offset)}>
            <DropMarker />
          </DragstateContext.Provider>
        </div>
      )
      const marker = container.querySelector<HTMLElement>('[data-tb="drop-marker"]')
      expect(marker?.style.display).toBe('block')
      expect(inlineLook(marker)).toEqual([])
      unmount()
    }
  })
})
