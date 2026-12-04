import type { CSSProperties } from 'react'

/**
 * Text an agent removed, struck through where it was. Not part of the
 * document: not editable, skipped by the caret and left out of copies
 * (data-tb-ui), and hidden from screen readers, which hear the change as a
 * sentence from the editor's announcer instead. Struck inline, as that is
 * what it means; its colour and how faint it is are a stylesheet's.
 */
export function AgentRemoved({ text, color, fading }: { text: string, color?: string, fading?: boolean }) {
  return (
    <span
      contentEditable={false}
      aria-hidden
      data-tb='agent-removed'
      data-tb-ui=''
      data-fading={fading ? '' : undefined}
      style={{
        textDecoration: 'line-through',
        userSelect: 'none',
        ...(color ? { '--tb-agent-color': color } : {})
      } as CSSProperties}
    >
      {text}
    </span>
  )
}
