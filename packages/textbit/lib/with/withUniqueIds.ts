import { Editor, Element, type Descendant, type Node } from 'slate'
import { sharedOf } from '../yjs/binding'
import { newIdFor } from '../editor/newId'

/*
 * If a node is in any way inserted or created it must be assigned a unique id.
 * If copied, or split, the inserted node — and every nested element inside it —
 * must have its id overridden if it collides with any existing id in the editor
 * or with another id appearing earlier in the same subtree.
 */

export function withUniqueIds(editor: Editor) {
  const { apply } = editor
  // The ids in the document, for the document as it was when they were read:
  // kept up to date across inserts, read again after anything else
  let index: { children: Descendant[], ids: Set<string> } | undefined
  let applied = 0
  const idsNow = (): Set<string> => {
    if (index?.children !== editor.children) {
      index = { children: editor.children, ids: collectExistingIds(editor) }
    }
    return index.ids
  }

  editor.apply = (operation) => {
    applied++
    // A remote change is the shared document's state. Rewriting it here would
    // only change this copy, which then disagrees with every other.
    if (isRemote(editor)) {
      return apply(operation)
    }

    if (operation.type === 'insert_node') {
      const ids = idsNow()
      const rewritten = rewriteSubtreeIds(editor, ids, operation.node)
      const before = applied
      apply(rewritten ? { ...operation, node: rewritten } : operation)
      // Nothing else changed the document meanwhile: the index holds, with
      // the inserted ids in it already
      if (applied === before && index?.ids === ids) {
        index.children = editor.children
      }
      return
    }

    if (operation.type === 'split_node') {
      const node = operation.properties

      if ('id' in node && typeof node.id === 'string' && idsNow().has(node.id)) {
        return apply({
          ...operation,
          properties: {
            ...operation.properties,
            id: newIdFor(editor)
          }
        })
      }
    }

    apply(operation)
  }

  return editor
}

/** Whether the operation being applied is someone else's change to the shared field */
function isRemote(editor: Editor): boolean {
  return sharedOf(editor)?.isApplyingRemote() ?? false
}

/**
 * Walk the subtree of `inputNode` and rewrite any Element id that is missing or
 * that collides with an existing id in the editor (or with one already assigned
 * earlier in the walk). Returns a cloned node with rewrites applied, or null if
 * no rewrite was necessary.
 */
function rewriteSubtreeIds(editor: Editor, existing: Set<string>, inputNode: Node): Node | null {
  if (!Element.isElement(inputNode)) return null

  let changed = false

  const clone = structuredClone(inputNode)

  const walk = (n: Node) => {
    if (!Element.isElement(n)) return

    if (!n.id || existing.has(n.id)) {
      n.id = newIdFor(editor)
      changed = true
    }
    existing.add(n.id as string)

    for (const child of n.children) {
      walk(child)
    }
  }

  walk(clone)
  return changed ? clone : null
}

function collectExistingIds(editor: Editor): Set<string> {
  const ids = new Set<string>()
  for (const [n] of Editor.nodes(editor, { at: [], mode: 'all' })) {
    if (!Editor.isEditor(n) && Element.isElement(n) && typeof n.id === 'string') {
      ids.add(n.id)
    }
  }
  return ids
}


