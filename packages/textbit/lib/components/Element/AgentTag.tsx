import type { CSSProperties } from 'react'

/**
 * The agent's name above the first of its changes in a block, like the name
 * on a collaborator's cursor, in its colour. Fades with the change. Not part
 * of the document: left out of copies and hidden from screen readers. Inline
 * only where it sits and the agent's own colour, as --tb-agent-color; the
 * look is a stylesheet's, through data-tb.
 */
export function AgentTag({ name, color, fading }: { name: string, color?: string, fading?: boolean }) {
  return (
    <span
      contentEditable={false}
      aria-hidden
      data-tb='agent-tag'
      data-tb-ui=''
      data-fading={fading ? '' : undefined}
      style={{
        position: 'absolute',
        insetInlineStart: 0,
        bottom: '100%',
        whiteSpace: 'nowrap',
        pointerEvents: 'none',
        userSelect: 'none',
        ...(color ? { '--tb-agent-color': color } : {})
      } as CSSProperties}
    >
      {name}
    </span>
  )
}
