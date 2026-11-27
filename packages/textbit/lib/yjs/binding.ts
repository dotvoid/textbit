// Binds a Slate editor to a text field in a Y.js 14 document.
//
// Slate to Y.js: each of the editor's own operations becomes a change to the
// field's nodes, worked out from the editor's state before the operation.
//
// Y.js to Slate: on anyone else's change (another client, another editor on the
// same field, an undo), the blocks it touched are read from Y.js and the editor
// is brought to them with the smallest Slate operations a comparison finds. The
// editor is never updated by replaying a delta, so it cannot drift from Y.js
// that way, and a change to a block puts that block right whatever it held.
//
// Loading and following others never write: those operations are not
// normalized, and not translated.
import * as Y from '@y/y'
import * as delta from 'lib0/delta'
import { Editor, Element, Node, Path, Point, Text, Transforms, type Descendant, type Operation } from 'slate'
import { rangeToRelativePositions, relativePositionsToRange } from './positions'
import {
  attrsOf,
  blocksOf,
  canonical,
  comparable,
  elementDelta,
  fieldToValue,
  holdsText,
  isInline,
  marksOf,
  sameLeaf,
  toSlateElement,
  withChildren,
  yLength,
  yOffset,
  childAt,
  type TBRenderer
} from './model'

/** What `bindField` takes */
export interface TBBindOptions {
  /**
   * The origin of this editor's changes in Y.js transactions. Default: a new
   * object. Give one to recognise the editor's changes elsewhere.
   */
  origin?: object
  /**
   * Shows the field through a Y.js 14 renderer, such as the suggestions view
   * of a fork: suggested insertions and deletions carry the `_suggested` mark,
   * and the editor writes in what it shows
   */
  renderer?: TBRenderer
  /** More of the document the editor's undo covers, such as a layer it changes with its edits */
  undoScope?: Y.Node[]
  /** Milliseconds within which changes are undone together. Default: Y.js's, `500`. */
  captureTimeout?: number
  /**
   * An undo to use rather than a new one, tracking this binding's `origin`:
   * kept, not destroyed, when the binding is released, so binding the field
   * again keeps what can be undone. `undoScope` and `captureTimeout` are then
   * its own.
   */
  undoManager?: Y.UndoManager
  /**
   * Whether the editor is composing, as with an input method: others' changes
   * wait until it is done, so the composition is not broken off.
   * `Textbit.Root` gives slate-react's.
   */
  isComposing?: () => boolean
}

/** An editor's link to its text field, from `bindField` or `sharedOf` */
export interface TBSharedField {
  /** The text field */
  field: Y.Node
  /** The renderer the editor shows the field through, if any */
  renderer?: TBRenderer
  /** The origin of this editor's changes */
  origin: object
  /** Undoes and redoes this editor's own changes, and only them */
  undoManager: Y.UndoManager
  /**
   * Makes changes through this editor under another origin, such as an agent's
   * working in the person's editor: they are this editor's own changes, but
   * neither in its undo nor the person's in the document's history.
   */
  withOrigin(origin: unknown, change: () => void): void
  /**
   * Makes the editor's changes in `change` one Y.js transaction, under the
   * origin of now: one update for others, one step to undo. An agent's edit,
   * many operations, is one change this way.
   */
  batch(change: () => void): void
  /** The origin changes are made under now: this editor's, or the one `withOrigin` set */
  currentOrigin(): unknown
  /** Whether the editor is applying someone else's change: plugins must leave those alone */
  isApplyingRemote(): boolean
  /** Whether the editor shows exactly what Y.js holds */
  check(): boolean
  /** Brings the editor to what Y.js holds; returns whether anything differed */
  reread(): boolean
  /** What happened, for watching: own operations, others' changes, re-reads that found a difference */
  stats: {
    /** Operations made in this editor and written to the field */
    local: number
    /** Changes from others applied to the editor */
    remote: number
    /** Re-reads that found the editor different from the field */
    rereads: number
  }
  /** Unbinds the editor; it keeps its content and stops following the field */
  release(): void
}

const BOUND = new WeakMap<Editor, TBSharedField>()

/** The text field an editor is bound to, if any */
export function sharedOf(editor: Editor): TBSharedField | undefined {
  return BOUND.get(editor)
}

/**
 * Binds an editor to a text field: the editor shows the field, and its edits
 * change it. `createTextbitEditor` and `Textbit.Root` do this when given a
 * shared field.
 */
// Where an editor bound later than it is made, as React's is, takes its binding:
// at the core of its plugins, as when it is bound as it is made
const SLOTS = new WeakMap<Editor, { apply: Editor['apply'] }>()

/**
 * Keeps a place for a binding made later, at the core of the editor: call it
 * on a Slate editor of your own before any plugin wraps it (`withReact`,
 * `withHistory`, your own), and `bindField` binds there, so every operation
 * the plugins make reaches the field as they make it. Bound after the plugins
 * without it, the field gets the operations before the plugins change them.
 * `createTextbitEditor` and `Textbit.Root` do this themselves.
 */
export function prepareBinding(editor: Editor): void {
  const slot = { apply: editor.apply }
  editor.apply = (op) => slot.apply(op)
  SLOTS.set(editor, slot)
}

/**
 * Binds a Slate editor to a text field of a Y.js document: the editor's operations are written
 * to the field, and others' changes to the field reach the editor. Call `unbind` when done.
 */
export function bindField(editor: Editor, field: Y.Node, options: TBBindOptions = {}): TBSharedField {
  const doc = field.doc
  if (!doc) {
    throw new Error('textbit: the text field must be part of a Y.js document')
  }
  if (BOUND.has(editor)) {
    throw new Error('textbit: this editor is bound to a text field already')
  }
  const { renderer } = options
  const origin = options.origin ?? { textbit: 'editor' }
  const stats = { local: 0, remote: 0, rereads: 0 }
  // Applying others' changes: neither normalized nor translated
  let remote = false
  // The origin this editor writes under now
  let current: unknown = origin
  // Shown through a renderer, the editor follows its own changes too
  let followOwn = false
  // Applying its own operation: Y.js has it, Slate not yet. Anything that
  // would bring the editor to Y.js now waits until Slate has it too. What it
  // writes is its own by this, not by origin: another editor may write under
  // the same origin, and what it writes this editor has yet to show.
  let applyingOwn = false
  // Inside `batch`: what Y.js tells at the end of the transaction is this editor's own
  let batching = 0

  const read = () => fieldToValue(field, renderer)
  // The selection before the editor's latest own change, for undo to put back
  let selectionBefore: Positions | undefined
  const keepSelection = () => {
    selectionBefore = editor.selection && BOUND.has(editor)
      ? rangeToRelativePositions(editor, editor.selection)
      : undefined
  }
  const write = (node: Y.Node, d: delta.DeltaAny) => {
    node.applyDelta(d, undefined, renderer ? { renderer } : undefined)
  }

  editor.children = read()

  const slot = SLOTS.get(editor)
  const apply = slot?.apply ?? editor.apply
  const { getDirtyPaths, undo, redo } = editor
  const setApply = (to: Editor['apply']) => {
    if (slot) {
      slot.apply = to
    } else {
      editor.apply = to
    }
  }
  editor.getDirtyPaths = (op) => (remote ? [] : getDirtyPaths(op))
  setApply((given: Operation) => {
    if (remote || given.type === 'set_selection') {
      applied?.push(given)
      apply(given)
      return
    }
    // Others' changes held while composing come first; the editor's own
    // operation, made before them, moves with what they did
    const op = held ? afterHeld(given) : given
    if (!op) {
      return
    }
    stats.local++
    keepSelection()
    applyingOwn = true
    try {
      if (op.type === 'move_node') {
        moveNode(op)
      } else {
        doc.transact(() => translate(op), current)
        apply(op)
      }
    } finally {
      applyingOwn = false
    }
    if (followOwn) {
      followOwn = false
      reconcile()
    }
  })

  function moveNode(op: Extract<Operation, { type: 'move_node' }>) {
    const node = Node.get(editor, op.path) as Descendant
    const removal = locate(op.path)
    apply(op)
    const target = Path.transform(op.path, op)
    doc!.transact(() => {
      write(removal.parent, at(removal.offset).delete(yLength(node)).done())
      if (target) {
        const destination = locate(target)
        write(destination.parent, withChildren(at(destination.offset), [node]).done())
      }
    }, current)
  }

  // The Y.js node of a Slate element, by its path
  function yNodeAt(path: Path): Y.Node {
    return yNodeAtPath(editor, field, path)
  }

  // The Y.js parent of a Slate node, and the node's offset in it
  function locate(path: Path) {
    const parentPath = Path.parent(path)
    const parent = parentPath.length ? (Node.get(editor, parentPath) as Element) : editor
    return { parent: yNodeAt(parentPath), offset: yOffset(parent, path[path.length - 1]) }
  }

  function translate(op: Operation) {
    switch (op.type) {
      case 'insert_text': {
        const leaf = Node.get(editor, op.path) as Text
        const { parent, offset } = locate(op.path)
        write(parent, at(offset + op.offset).insert(op.text, marksOf(leaf) ?? null).done())
        return
      }
      case 'remove_text': {
        const { parent, offset } = locate(op.path)
        write(parent, at(offset + op.offset).delete(op.text.length).done())
        return
      }
      case 'insert_node': {
        if (Text.isText(op.node) && !op.node.text) {
          return
        }
        const { parent, offset } = locate(op.path)
        write(parent, withChildren(at(offset), [op.node as Descendant]).done())
        return
      }
      case 'remove_node': {
        const length = yLength(op.node as Descendant)
        if (length) {
          const { parent, offset } = locate(op.path)
          write(parent, at(offset).delete(length).done())
        }
        return
      }
      case 'set_node': {
        const node = Node.get(editor, op.path) as Descendant
        if (Text.isText(node)) {
          const format: Record<string, unknown> = {}
          for (const key of keysOf(op.properties, op.newProperties)) {
            if (!key.startsWith('_')) {
              format[key] = (op.newProperties as Record<string, unknown>)[key] ?? null
            }
          }
          if (node.text.length && Object.keys(format).length) {
            const { parent, offset } = locate(op.path)
            write(parent, at(offset).retain(node.text.length, format).done())
          }
          return
        }
        setAttributes(yNodeAt(op.path), op.properties, op.newProperties)
        return
      }
      case 'split_node': {
        const node = Node.get(editor, op.path)
        if (Text.isText(node)) {
          return // in Y.js, leaves are runs of formatting: nothing to split
        }
        const element = node as Element
        const from = yOffset(element, op.position)
        const length = yOffset(element, element.children.length) - from
        const sibling = { ...(op.properties as Partial<Element>), children: element.children.slice(op.position) } as Element
        const { parent, offset } = locate(op.path)
        const original = yNodeAt(op.path)
        if (length > from) {
          // The larger half keeps the Y.js node, and with it what others type
          // in it at the same time and the positions anchored there. It takes
          // the new element's attributes; the smaller half before it is new.
          const was = withoutChildren(element)
          const will = withoutChildren(sibling)
          const head = { ...was, children: element.children.slice(0, op.position) } as Element
          if (from) {
            write(original, at(0).delete(from).done())
          }
          setAttributes(original, was, will)
          write(parent, at(offset).insert([elementDelta(head)]).done())
          return
        }
        if (length) {
          write(original, at(from).delete(length).done())
        }
        write(parent, at(offset + 1).insert([elementDelta(sibling)]).done())
        return
      }
      case 'merge_node': {
        const node = Node.get(editor, op.path)
        if (Text.isText(node)) {
          return
        }
        const previousPath = Path.previous(op.path)
        const previous = Node.get(editor, previousPath) as Element
        const end = yOffset(previous, previous.children.length)
        write(yNodeAt(previousPath), withChildren(at(end), (node as Element).children).done())
        const { parent, offset } = locate(op.path)
        write(parent, at(offset).delete(1).done())
        return
      }
    }
  }

  function setAttributes(y: Y.Node, before: object, after: object) {
    const old = before as Record<string, unknown>
    const next = after as Record<string, unknown>
    for (const key of keysOf(before, after)) {
      if (key === 'properties') {
        const was = attrsOf({ properties: old.properties })
        const now = attrsOf({ properties: next.properties })
        for (const name of keysOf(was, now)) {
          if (now[name] === undefined) {
            y.deleteAttr(name)
          } else if (canonical(now[name]) !== canonical(was[name])) {
            y.setAttr(name, now[name])
          }
        }
        continue
      }
      // Slate removes what is set to null, as it does what is unset
      if (next[key] === undefined || next[key] === null) {
        y.deleteAttr(key)
      } else {
        y.setAttr(key, next[key])
      }
    }
  }

  // Others' changes waiting for a composition to end, and the operations
  // applying them made, while they are recorded
  let held = false
  let applied: Operation[] | undefined
  const composing = () => options.isComposing?.() === true
  const { onChange } = editor
  // A composition ends with a change, of the text or the selection
  editor.onChange = (change) => {
    onChange(change)
    if (held && !composing()) {
      held = false
      reconcile()
    }
  }
  function afterHeld(op: Operation): Operation | undefined {
    held = false
    const through: Operation[] = []
    applied = through
    try {
      reconcile()
    } finally {
      applied = undefined
    }
    return transformed(op, through)
  }

  // Y.js to Slate: inside blocks, block by block; when blocks come or go, the field
  const observer = (change: delta.DeltaAny) => {
    if (applyingOwn || batching > 0) {
      followOwn = Boolean(renderer)
      return
    }
    stats.remote++
    if (held || composing()) {
      held = true
      return
    }
    const blocks = changedBlocks(change)
    if (!blocks) {
      reconcile()
      return
    }
    remote = true
    let whole = false
    try {
      Editor.withoutNormalizing(editor, () => {
        for (const index of blocks) {
          const current = editor.children[index]
          const node = childAt(field, index, renderer)
          const desired = node instanceof Y.Node ? toSlateElement(node, renderer) : undefined
          if (!current || !desired || !same(current, desired)) {
            whole = true
            return
          }
          update([index], current, desired)
        }
      })
    } finally {
      remote = false
    }
    if (whole) {
      reconcile()
    }
  }
  field.on('delta', observer)

  // Accepting or rejecting a suggestion changes what is shown, not the field
  const shown = () => {
    if (applyingOwn) {
      // e.g. a renderer passing the editor's own change on to the content
      followOwn = true
    } else if (composing()) {
      held = true
    } else if (!remote) {
      reconcile()
    }
  }
  const events = renderer && 'on' in renderer && 'off' in renderer
    ? (renderer as unknown as { on: (name: string, f: () => void) => void, off: (name: string, f: () => void) => void })
    : undefined
  events?.on('change', shown)

  function reconcile(): boolean {
    const desired = read()
    if (comparable(blocksOf(editor.children)) === comparable(desired)) {
      return false
    }
    remote = true
    try {
      Editor.withoutNormalizing(editor, () => {
        reconcileElements([], editor.children, desired)
      })
    } finally {
      remote = false
    }
    return true
  }

  function reconcileElements(path: Path, current: Descendant[], desired: Descendant[]) {
    let prefix = 0
    while (prefix < current.length && prefix < desired.length && same(current[prefix], desired[prefix])) {
      prefix++
    }
    let suffix = 0
    while (
      suffix < current.length - prefix &&
      suffix < desired.length - prefix &&
      same(current[current.length - 1 - suffix], desired[desired.length - 1 - suffix])
    ) {
      suffix++
    }
    for (let k = 0; k < suffix; k++) {
      update(path.concat(current.length - 1 - k), current[current.length - 1 - k], desired[desired.length - 1 - k])
    }
    for (let k = 0; k < prefix; k++) {
      update(path.concat(k), current[k], desired[k])
    }
    const removed = current.slice(prefix, current.length - suffix)
    for (let k = removed.length - 1; k >= 0; k--) {
      editor.apply({ type: 'remove_node', path: path.concat(prefix + k), node: removed[k] })
    }
    desired.slice(prefix, desired.length - suffix).forEach((node, k) => {
      editor.apply({ type: 'insert_node', path: path.concat(prefix + k), node })
    })
  }

  // Whether two elements are one: by id, or without ids by their place and
  // type, so a change inside a block without an id updates it rather than
  // replacing it, and the caret stays where it was
  function same(a: Descendant, b: Descendant): boolean {
    if (Element.isElement(a) && Element.isElement(b)) {
      if (a.id !== undefined || b.id !== undefined) {
        return a.id === b.id
      }
      return a.type === b.type && a.class === b.class
    }
    return false
  }

  function update(path: Path, current: Descendant, desired: Descendant) {
    if (comparable([current]) === comparable([desired])) {
      return
    }
    const a = current as unknown as Record<string, unknown> & Element
    const b = desired as unknown as Record<string, unknown> & Element
    const properties: Record<string, unknown> = {}
    const newProperties: Record<string, unknown> = {}
    for (const key of keysOf(a, b)) {
      if (key !== 'children' && canonical(a[key]) !== canonical(b[key])) {
        properties[key] = a[key]
        newProperties[key] = b[key]
      }
    }
    if (Object.keys(newProperties).length) {
      editor.apply({ type: 'set_node', path, properties, newProperties })
    }
    if (holdsText(a) && holdsText(b)) {
      updateText(path, a, b)
    } else {
      reconcileElements(path, a.children, b.children)
    }
  }

  // Text in one element: leaf by leaf when only text changed, otherwise all of
  // it, keeping the selection at the same character
  function updateText(path: Path, current: Element, desired: Element) {
    const a = current.children
    const b = desired.children
    const alike = a.length === b.length && a.every((child, i) => {
      const other = b[i]
      if (Text.isText(child) && Text.isText(other)) {
        return sameLeaf(child, other) || (child.text === '' && other.text === '')
      }
      return isInline(child) && isInline(other) && (child as Element).id === (other as Element).id
    })
    if (alike) {
      a.forEach((child, i) => {
        const other = b[i]
        if (Text.isText(child) && Text.isText(other)) {
          replaceText(path.concat(i), child.text, other.text)
        } else {
          update(path.concat(i), child, other)
        }
      })
      return
    }
    if (reformat(path, a, b)) {
      return
    }
    const selection = editor.selection
    // The caret stays by the same character: past what changed, it moves by
    // what was added or removed before it
    const shift = shifted(Node.string(current), Node.string(desired))
    const anchor = selection && shift(offsetIn(path, selection.anchor))
    const focus = selection && shift(offsetIn(path, selection.focus))
    for (let i = a.length - 1; i >= 0; i--) {
      editor.apply({ type: 'remove_node', path: path.concat(i), node: a[i] })
    }
    b.forEach((node, i) => editor.apply({ type: 'insert_node', path: path.concat(i), node }))
    if (selection && (anchor !== null || focus !== null)) {
      const newAnchor = anchor !== null ? pointAt(path, anchor) : editor.selection?.anchor
      const newFocus = focus !== null ? pointAt(path, focus) : editor.selection?.focus
      if (newAnchor && newFocus) {
        editor.apply({ type: 'set_selection', properties: editor.selection, newProperties: { anchor: newAnchor, focus: newFocus } })
      }
    }
  }

  // The same text, formatted otherwise: leaves are split where the new ones
  // begin, given the new marks and joined where they now match, so what did
  // not change is not replaced and the caret goes with its character.
  // False, doing nothing, when it is more than formatting.
  function reformat(path: Path, a: Descendant[], b: Descendant[]): boolean {
    if (!a.every(Text.isText) || !b.every(Text.isText)) {
      return false
    }
    const before = a as Text[]
    const after = b as Text[]
    if (before.map((leaf) => leaf.text).join('') !== after.map((leaf) => leaf.text).join('') ||
      (after.length > 1 && after.some((leaf) => leaf.text === ''))) {
      return false
    }
    // Where each new leaf ends
    const ends: number[] = []
    let offset = 0
    for (const leaf of after) {
      offset += leaf.text.length
      ends.push(offset)
    }
    // 1. Split, from the end so the paths before stay
    let start = before.reduce((sum, leaf) => sum + leaf.text.length, 0)
    for (let i = before.length - 1; i >= 0; i--) {
      const leaf = before[i]
      start -= leaf.text.length
      for (let at = leaf.text.length - 1; at > 0; at--) {
        if (ends.includes(start + at)) {
          const marks = leafProperties(Node.get(editor, path.concat(i)) as Text)
          editor.apply({ type: 'split_node', path: path.concat(i), position: at, properties: marks })
        }
      }
    }
    // 2. Each leaf now lies in one of the new ones: their marks
    const element = Node.get(editor, path) as Element
    const owner: number[] = []
    offset = 0
    let k = 0
    element.children.forEach((child, i) => {
      const leaf = child as Text
      while (k < ends.length - 1 && offset >= ends[k]) {
        k++
      }
      owner.push(k)
      const wanted = after[k]
      const properties: Record<string, unknown> = {}
      const newProperties: Record<string, unknown> = {}
      for (const key of keysOf(leaf as unknown as Record<string, unknown>, wanted as unknown as Record<string, unknown>)) {
        const was = (leaf as unknown as Record<string, unknown>)[key]
        const will = (wanted as unknown as Record<string, unknown>)[key]
        if (key !== 'text' && canonical(was) !== canonical(will)) {
          properties[key] = was
          newProperties[key] = will
        }
      }
      if (Object.keys(newProperties).length) {
        editor.apply({ type: 'set_node', path: path.concat(i), properties, newProperties })
      }
      offset += leaf.text.length
    })
    // 3. Joined where they are one new leaf, from the end
    for (let i = owner.length - 1; i > 0; i--) {
      if (owner[i] === owner[i - 1]) {
        const previous = Node.get(editor, path.concat(i - 1)) as Text
        const marks = leafProperties(Node.get(editor, path.concat(i)) as Text)
        editor.apply({ type: 'merge_node', path: path.concat(i), position: previous.text.length, properties: marks })
      }
    }
    return true
  }

  function replaceText(path: Path, before: string, after: string) {
    let start = 0
    while (start < before.length && start < after.length && before[start] === after[start]) {
      start++
    }
    let end = 0
    while (end < before.length - start && end < after.length - start && before[before.length - 1 - end] === after[after.length - 1 - end]) {
      end++
    }
    const removed = before.slice(start, before.length - end)
    const inserted = after.slice(start, after.length - end)
    if (removed) {
      editor.apply({ type: 'remove_text', path, offset: start, text: removed })
    }
    if (inserted) {
      editor.apply({ type: 'insert_text', path, offset: start, text: inserted })
    }
  }

  // A point in an element as a character offset, and back
  // Where an offset in a text is once it changed: before the change it stays,
  // after the change it moves with the text, in it it goes to its end
  function shifted(before: string, after: string) {
    let start = 0
    while (start < before.length && start < after.length && before[start] === after[start]) {
      start++
    }
    let end = 0
    while (end < before.length - start && end < after.length - start &&
      before[before.length - 1 - end] === after[after.length - 1 - end]) {
      end++
    }
    return (offset: number | null) => offset === null || offset <= start
      ? offset
      : offset >= before.length - end
        ? offset + after.length - before.length
        : after.length - end
  }

  function offsetIn(path: Path, point: Point): number | null {
    if (!Path.isAncestor(path, point.path)) {
      return null
    }
    let offset = 0
    for (const [text, textPath] of Node.texts(Node.get(editor, path))) {
      if (Path.equals(path.concat(textPath), point.path)) {
        return offset + point.offset
      }
      offset += text.text.length
    }
    return offset
  }

  function pointAt(path: Path, offset: number): Point {
    let rest = offset
    let last: Point = { path: path.concat(0), offset: 0 }
    for (const [text, textPath] of Node.texts(Node.get(editor, path))) {
      last = { path: path.concat(textPath), offset: text.text.length }
      if (rest <= text.text.length) {
        return { path: path.concat(textPath), offset: rest }
      }
      rest -= text.text.length
    }
    return last
  }

  // Given, the undo outlives this binding: binding again, say with another
  // renderer, keeps what can be undone
  const undoManager = options.undoManager ?? new Y.UndoManager([field, ...(options.undoScope ?? [])], {
    trackedOrigins: new Set([origin]),
    ...(options.captureTimeout !== undefined ? { captureTimeout: options.captureTimeout } : {})
  })
  // Undo puts the selection back where it was before the change, as Y.js
  // keeps it: relative positions in the stack item, made before the change
  // and found again after the undo, wherever others' typing moved the text
  const added = ({ stackItem }: { stackItem: { meta: Map<unknown, unknown> } }) => {
    if (selectionBefore && !stackItem.meta.has(SELECTION)) {
      stackItem.meta.set(SELECTION, selectionBefore)
    }
  }
  const popped = ({ stackItem }: { stackItem: { meta: Map<unknown, unknown> } }) => {
    const kept = stackItem.meta.get(SELECTION) as Positions | undefined
    const range = kept && relativePositionsToRange(editor, kept)
    if (range) {
      Transforms.select(editor, range)
    }
  }
  undoManager.on('stack-item-added', added)
  undoManager.on('stack-item-popped', popped)
  editor.undo = () => {
    keepSelection()
    undoManager.undo()
  }
  editor.redo = () => {
    keepSelection()
    undoManager.redo()
  }

  const shared: TBSharedField = {
    field,
    ...(renderer ? { renderer } : {}),
    origin,
    undoManager,
    stats,
    isApplyingRemote: () => remote,
    currentOrigin: () => current,
    batch: (change) => {
      batching++
      try {
        doc.transact(change, current)
      } finally {
        batching--
      }
      if (followOwn && batching === 0) {
        followOwn = false
        reconcile()
      }
    },
    withOrigin: (other, change) => {
      const previous = current
      current = other
      try {
        change()
      } finally {
        current = previous
      }
    },
    check: () => comparable(blocksOf(editor.children)) === comparable(read()),
    reread: () => {
      const differed = reconcile()
      if (differed) {
        stats.rereads++
      }
      return differed
    },
    release: () => {
      field.off('delta', observer)
      events?.off('change', shown)
      undoManager.off('stack-item-added', added)
      undoManager.off('stack-item-popped', popped)
      if (!options.undoManager) {
        undoManager.destroy()
      }
      setApply(apply)
      editor.getDirtyPaths = getDirtyPaths
      editor.onChange = onChange
      editor.undo = undo
      editor.redo = redo
      BOUND.delete(editor)
    }
  }
  BOUND.set(editor, shared)
  return shared
}

type Positions = { anchor: Y.RelativePosition, focus: Y.RelativePosition }

// An operation made before others', moved through what theirs did; none when
// what it changes is gone
function transformed(op: Operation, through: Operation[]): Operation | undefined {
  let current: Operation | undefined = op
  for (const other of through) {
    current = current && transformOne(current, other)
  }
  return current
}

function transformOne(op: Operation, other: Operation): Operation | undefined {
  switch (op.type) {
    case 'insert_text':
    case 'remove_text': {
      const point = Point.transform({ path: op.path, offset: op.offset }, other)
      return point ? { ...op, path: point.path, offset: point.offset } : undefined
    }
    case 'move_node': {
      const path = Path.transform(op.path, other)
      const newPath = Path.transform(op.newPath, other)
      return path && newPath ? { ...op, path, newPath } : undefined
    }
    case 'set_selection':
      return op
    default: {
      const path = Path.transform(op.path, other)
      return path ? { ...op, path } : undefined
    }
  }
}
const SELECTION = 'textbit:selection'

/** The Y.js node of a Slate element in a field, by its path */
export function yNodeAtPath(editor: Editor, field: Y.Node, path: Path): Y.Node {
  // Through the editor's renderer, as it shows the field: offsets count what
  // is suggested deleted too
  const renderer = BOUND.get(editor)?.renderer
  let y = field
  let slate: { children: Descendant[] } = editor
  for (const index of path) {
    const child = childAt(y, yOffset(slate, index), renderer)
    if (!(child instanceof Y.Node)) {
      throw new Error(`textbit: no Y.js node at ${JSON.stringify(path)}`)
    }
    y = child
    slate = slate.children[index] as Element
  }
  return y
}

// The indexes of the blocks a change modified, or nothing when blocks were
// added or removed. Read by their fields: more than one copy of lib0 may be
// loaded, so its classes cannot be told apart with instanceof.
function changedBlocks(change: delta.DeltaAny): number[] | undefined {
  const blocks: number[] = []
  let index = 0
  for (const op of change.children) {
    if ('retain' in op && typeof op.retain === 'number') {
      if (op.format) {
        return undefined
      }
      index += op.retain
    } else if ('value' in op) {
      blocks.push(index)
      index++
    } else {
      return undefined
    }
  }
  return blocks
}

function at(offset: number): delta.DeltaBuilderAny {
  const d: delta.DeltaBuilderAny = delta.create()
  return offset ? d.retain(offset) : d
}

// An element's attributes alone
function withoutChildren(element: Element): Record<string, unknown> {
  return Object.fromEntries(Object.entries(element).filter(([key]) => key !== 'children'))
}

// Everything of a leaf but its text, shown-only marks included
function leafProperties(leaf: Text): Partial<Text> {
  return Object.fromEntries(Object.entries(leaf).filter(([key]) => key !== 'text')) as Partial<Text>
}

function keysOf(...objects: object[]): string[] {
  return [...new Set(objects.flatMap((o) => Object.keys(o)))]
}
