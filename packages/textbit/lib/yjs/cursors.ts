// Cursors in a shared text field, through Y.js awareness. A cursor is the
// selection as relative positions, so it follows the text. With several editors
// on one document in one page, only the one in use sends: an editor without
// focus never moves or clears the person's cursor, and one focused again shows
// its own.
import * as Y from '@y/y'
import type { Awareness } from '@y/protocols/awareness'
import type { Editor, Range } from 'slate'
import { pointToRelativePosition, relativePositionToPoint } from './positions'
import { setPresenceField } from './presence'

/** How a cursor is shared */
export interface TBCursorOptions {
  /** The awareness field of the cursor's position. Default: `'selection'`. */
  stateField?: string
  /** The awareness field of `data`. Default: `'data'`. */
  dataField?: string
  /** Whether the cursor is sent as it moves. Default: `true`. */
  autoSend?: boolean
  /** Shown to others with the cursor, e.g. `{ name, color }` */
  data?: Record<string, unknown>
}

/** Another person's cursor in this editor's field */
export interface TBRemoteCursor {
  /** Their awareness client id */
  clientId: number
  /** What they share with it, e.g. `{ name, color }` */
  data: Record<string, unknown> | undefined
  /** Where it is in this editor */
  range: Range
}

interface CursorState {
  anchor: number[]
  focus: number[]
}

// Which binding last wrote each cursor field of an awareness: only it clears it
const writers = new WeakMap<Awareness, Map<string, object>>()
// How each editor shows its cursor again
const showers = new WeakMap<Editor, () => void>()

/**
 * Shares an editor's cursor through awareness while `isActive` says it is in
 * use. Returns a function that stops sharing.
 */
export function withSharedCursor(
  editor: Editor,
  awareness: Awareness,
  options: TBCursorOptions = {},
  isActive: () => boolean = () => true
): () => void {
  const stateField = options.stateField ?? 'selection'
  const dataField = options.dataField ?? 'data'
  if (options.data) {
    setPresenceField(awareness, dataField, options.data)
  }
  let fields = writers.get(awareness)
  if (!fields) {
    fields = new Map()
    writers.set(awareness, fields)
  }
  const written = fields
  // This binding: another editor on the same awareness may have written the
  // cursor since, even the same one, and that is not this editor's to clear
  const me = {}
  let mine: string | undefined
  const shown = () => JSON.stringify(awareness.getLocalState()?.[stateField] ?? null)
  const showing = () => written.get(stateField) === me && shown() === mine
  const { onChange } = editor
  editor.onChange = (change) => {
    onChange(change)
    if (options.autoSend !== false && isActive()) {
      sendCursor()
    }
  }
  const show = () => {
    if (options.autoSend !== false && isActive()) {
      sendCursor()
    }
  }
  showers.set(editor, show)

  function sendCursor() {
    const state = cursorState(editor, editor.selection)
    if (state === null && !showing()) {
      return
    }
    const json = JSON.stringify(state)
    const now = shown()
    mine = json
    written.set(stateField, me)
    if (json !== now) {
      setPresenceField(awareness, stateField, state)
    }
  }

  return () => {
    editor.onChange = onChange
    if (showers.get(editor) === show) {
      showers.delete(editor)
    }
    // Its cursor goes with it, unless another editor's is showing now
    if (showing()) {
      written.delete(stateField)
      if (mine !== 'null') {
        setPresenceField(awareness, stateField, null)
      }
    }
  }
}

/**
 * Shows the editor's cursor again while it is in use, as when it gets focus
 * back with the selection it had: nothing changes then, so nothing sends it
 */
export function showSharedCursor(editor: Editor): void {
  showers.get(editor)?.()
}

/** The editor's selection as it is shared: relative positions as bytes */
export function cursorState(editor: Editor, selection: Range | null): CursorState | null {
  if (!selection) {
    return null
  }
  const anchor = pointToRelativePosition(editor, selection.anchor)
  const focus = pointToRelativePosition(editor, selection.focus)
  if (!anchor || !focus) {
    return null
  }
  return {
    anchor: Array.from(Y.encodeRelativePosition(anchor)),
    focus: Array.from(Y.encodeRelativePosition(focus))
  }
}

/** The other people's cursors that are in this editor's field */
export function remoteCursors(editor: Editor, awareness: Awareness, options: TBCursorOptions = {}): TBRemoteCursor[] {
  const stateField = options.stateField ?? 'selection'
  const dataField = options.dataField ?? 'data'
  const cursors: TBRemoteCursor[] = []
  for (const [clientId, state] of awareness.getStates() as Map<number, Record<string, unknown>>) {
    if (clientId === awareness.clientID) {
      continue
    }
    const cursor = state[stateField]
    if (!isCursorState(cursor)) {
      continue
    }
    const anchor = relativePositionToPoint(editor, Y.decodeRelativePosition(Uint8Array.from(cursor.anchor)))
    const focus = relativePositionToPoint(editor, Y.decodeRelativePosition(Uint8Array.from(cursor.focus)))
    if (anchor && focus) {
      const data = state[dataField]
      cursors.push({
        clientId,
        data: typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : undefined,
        range: { anchor, focus }
      })
    }
  }
  return cursors
}

function isCursorState(value: unknown): value is CursorState {
  return typeof value === 'object' && value !== null &&
    Array.isArray((value as CursorState).anchor) && Array.isArray((value as CursorState).focus)
}
