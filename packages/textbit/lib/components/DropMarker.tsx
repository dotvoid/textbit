import React, { useContext, useRef, useLayoutEffect, useState } from 'react'
import { DragstateContext } from '../contexts/DragStateContext'

/**
 * Shows where a dragged block or dropped file would go: a line between blocks,
 * or a box around a block that takes drops itself, while something is dragged
 * over the editor. Place it in `Textbit.Editable`. Inline only where it is; style
 * it through `[data-tb="drop-marker"]`, `className` or `style`. `data-dragover`
 * says `between` or `around` while it shows, otherwise `none`.
 */
export function DropMarker({ className, style = {} }: {
  /** A class on the marker */
  className?: string
  /** A style on the marker, e.g. its colour */
  style?: React.CSSProperties
}) {
  const ref = useRef<HTMLDivElement>(null)
  const { offset, dragOver } = useContext(DragstateContext)
  const [origin, setOrigin] = useState<{ top: number, left: number } | null>(null)

  // The drop target is in viewport coordinates; the marker is placed in its
  // positioned parent
  useLayoutEffect(() => {
    const parent = ref.current?.offsetParent ?? ref.current?.parentElement
    if (dragOver && parent) {
      const { top, left } = parent.getBoundingClientRect()
      setOrigin({ top, left })
    }
  }, [dragOver, offset])

  const pos: React.CSSProperties = { display: 'none' }

  if (dragOver && offset && origin) {
    if (offset.around) {
      const { top, bottom, left, right } = offset.around
      pos.display = 'block'
      pos.top = top - origin.top
      pos.left = left - origin.left
      pos.width = right - left
      pos.height = bottom - top
    } else if (offset.line) {
      // Centred on the line between the blocks, whatever height it is styled
      pos.display = 'block'
      pos.top = offset.line.top - origin.top
      pos.transform = 'translateY(-50%)'
      pos.left = offset.line.left - origin.left
      pos.width = offset.line.width
    }
  }

  const dragOverState = !dragOver ? 'none' : offset?.around ? 'around' : 'between'

  return (
    <div
      ref={ref}
      className={className}
      data-tb='drop-marker'
      data-dragover={dragOverState}
      style={{
        pointerEvents: 'none',
        position: 'absolute',
        margin: 0,
        userSelect: 'none',
        ...pos,
        ...style
      }}
    />
  )
}
