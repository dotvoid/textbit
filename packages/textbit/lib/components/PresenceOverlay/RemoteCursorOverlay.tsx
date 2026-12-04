import { useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, PropsWithChildren } from 'react'

import { useRemoteCursorPositions, type RemoteCursorPosition } from './useRemoteCursorPositions'


interface CursorData {
  color?: string
  name?: string
}

interface CaretProps {
  caretPosition: NonNullable<RemoteCursorPosition['caret']>
  data: CursorData
  color?: string
}


/**
 * Draws other people's carets, names and selections over the editor. Inline
 * only where they are and the person's colour, as --tb-presence-color; the
 * look is a stylesheet's, through data-tb.
 */
export function RemoteCursorOverlay({ children }: PropsWithChildren): React.ReactElement {
  const containerRef = useRef<HTMLDivElement>(null) as React.RefObject<HTMLDivElement>
  const cursors = useRemoteCursorPositions(containerRef)

  const overlayStyle: CSSProperties = {
    height: '100%',
    position: 'relative'
  }

  return (
    <div style={overlayStyle} className='textbit-y-overlay' ref={containerRef}>
      {children}
      {cursors.map((cursor) => (
        <RemoteSelection key={cursor.clientId} cursor={cursor} />
      ))}
    </div>
  )
}


function RemoteSelection({ cursor }: { cursor: RemoteCursorPosition }): React.ReactElement | null {
  const data = cursor.data as CursorData | undefined
  if (!data) {
    return null
  }
  const selectionRects = cursor.selection
  const caretPosition = cursor.caret

  const color = data.color?.trim()

  return (
    <>
      {selectionRects.map((position, i) => (
        <div
          className='textbit-y-selection'
          data-tb='presence-selection'
          style={{
            position: 'absolute',
            pointerEvents: 'none',
            ...presenceColor(color),
            ...position
          }}
          key={i}
        />
      ))}
      {caretPosition && <Caret caretPosition={caretPosition} data={data} color={color} />}
    </>
  )
}

function Caret({ caretPosition, data, color }: CaretProps): React.ReactElement {
  const caretRef = useRef<HTMLDivElement>(null)
  const [placeAbove, setPlaceAbove] = useState(true)

  useEffect(() => {
    if (!caretRef.current) return

    const overlay = caretRef.current.closest('.textbit-y-overlay')
    if (!overlay) return

    const caretRect = caretRef.current.getBoundingClientRect()
    const overlayRect = overlay.getBoundingClientRect()

    setPlaceAbove((caretRect.top - overlayRect.top) > caretRect.height)
  }, [caretPosition])

  const caretStyle = useMemo<CSSProperties>(() => ({
    position: 'absolute',
    ...caretPosition,
    width: '2px',
    ...presenceColor(color)
  }), [caretPosition, color])

  const labelStyle = useMemo<CSSProperties>(() => ({
    position: 'absolute',
    transform: placeAbove
      ? 'translateY(-91%)'
      : `translateY(${caretPosition?.height || 44}px)`,
    width: 'max-content',
    whiteSpace: 'nowrap',
    top: 0
  }), [placeAbove, caretPosition?.height])

  return (
    <div
      ref={caretRef}
      style={caretStyle}
      className='textbit-y-caret'
      data-tb='presence-caret'
    >
      <div style={labelStyle} data-tb='presence-label'>
        {data?.name || '?'}
      </div>
    </div>
  )
}

/** The person's colour is data: passed on for a stylesheet to paint with */
function presenceColor(color?: string): CSSProperties {
  return (color ? { '--tb-presence-color': color } : {}) as CSSProperties
}
