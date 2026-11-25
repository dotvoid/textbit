import { Editor, Element, Point, Range } from 'slate'

/**
 * Prevents whitespace-only text from being inserted at the start of a
 * top-level block when `editor.allowEdgeWhitespace` is false.
 *
 * Trailing whitespace is not prevented during typing (the user may continue
 * with another word), but is trimmed on blur via `TextbitEditable`.
 *
 * Non-breaking spaces (\u00A0) and other Unicode spacers are intentionally
 * not affected.
 */
export function withTrimWhitespace(editor: Editor) {
  const { insertText } = editor

  editor.insertText = (text, options) => {
    if (editor.allowEdgeWhitespace === false && /^[\t\n\r\f\v ]+$/.test(text)) {
      // Where it goes: `at` when given, else the selection
      const where = options?.at ?? editor.selection
      const point = Point.isPoint(where)
        ? where
        : Range.isRange(where) && Range.isCollapsed(where) ? where.anchor : undefined
      if (point) {
        for (const [node, path] of Editor.levels(editor, { at: point })) {
          if (!Element.isElement(node) || path.length !== 1) continue
          if (Editor.isStart(editor, point, path)) {
            return
          }
        }
      }
    }

    insertText(text, options)
  }

  return editor
}
