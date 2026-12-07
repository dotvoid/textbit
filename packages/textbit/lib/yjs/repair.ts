// Repairs a shared text field by textbit's rules, for the one process that
// repairs a document: in y-quorum, the server holding it. A document held as
// a value is repaired the same way.
//
// Two people's changes can each be valid and still merge into a shape neither
// made. Y.js 14 cannot keep a node's content valid as it changes, as any
// remote update can break it again; what it has is the value, checked after
// the fact. So the field is read, put right with the same rules an editor
// applies to its own changes, and the repair written back as ordinary changes.
// Clients never do this on their own: two of them repairing the same thing at
// once duplicate or delete it.
import * as Y from '@y/y'
import { Editor, Node, Transforms, type Descendant } from 'slate'
import type { PluginDefinition } from '../types/textbit'
import { createTextbitEditor } from '../editor/createTextbitEditor'
import { newIdFor, type NewId } from '../editor/newId'
import { hashNode } from '../utils/hashNode'
import { aliasedTypes } from '../utils/aliases'
import { pluginsOf } from '../editor/pluginsOf'
import { sharedOf } from './binding'

/** What `repairValue` takes */
export interface TBRepairValueOptions {
  /** The document's plugins, as its editors have them */
  plugins?: PluginDefinition[]
  /**
   * Makes the ids the repair gives, as the document's editors make theirs.
   * Default: `crypto.randomUUID()`.
   */
  newId?: NewId
}

/** What `repairField` takes */
export interface TBRepairOptions extends TBRepairValueOptions {
  /** The origin of the repair's changes in Y.js transactions */
  origin?: object
}

/** What `repairValue` gives */
export interface TBRepairedValue {
  /** The document, repaired: a copy, also when nothing changed */
  value: Descendant[]
  /** Whether the repair changed anything */
  changed: boolean
}

/** How many rounds a repair may take before it gives up: rules that never settle */
const ROUNDS = 20

/**
 * Puts a text field right by textbit's rules: elements of an older type, one
 * of their plugin's `aliases`, given the type of now, every element normalized
 * as an editor normalizes its own changes, elements without an id given one,
 * and elements that share an id made unique. Of elements with the same id the
 * first in the field stays; a later exact copy is removed (a block two people
 * moved at once, as Y.js moves by copying), a later one that differs gets an
 * id of its own, so nothing anyone wrote is lost. Writes only what it changes;
 * returns whether it changed anything.
 */
export function repairField(field: Y.Node, options: TBRepairOptions = {}): boolean {
  const editor = createTextbitEditor({
    shared: field,
    ...(options.plugins ? { plugins: options.plugins } : {}),
    ...(options.origin ? { origin: options.origin } : {}),
    ...(options.newId ? { newId: options.newId } : {})
  })
  try {
    return repair(editor)
  } finally {
    sharedOf(editor)?.release()
  }
}

/**
 * Puts a document value right as `repairField` puts a field right, by the
 * same rules. The value given is not changed: the repair is made on a copy.
 */
export function repairValue(
  value: Descendant[],
  options: TBRepairValueOptions = {}
): TBRepairedValue {
  const editor = createTextbitEditor({
    value: structuredClone(value),
    ...(options.plugins ? { plugins: options.plugins } : {}),
    ...(options.newId ? { newId: options.newId } : {})
  })
  const changed = repair(editor)
  return { value: editor.children, changed }
}

/** The repair, round by round until nothing changes; returns whether anything did */
function repair(editor: Editor): boolean {
  let operations = 0
  const { apply } = editor
  editor.apply = (operation) => {
    if (operation.type !== 'set_selection') {
      operations++
    }
    apply(operation)
  }
  const aliases = aliasedTypes(pluginsOf(editor))
  try {
    for (let round = 0; round < ROUNDS; round++) {
      const before = operations
      Editor.withoutNormalizing(editor, () => {
        renameAliases(editor, aliases)
        giveIds(editor)
        while (makeIdsUnique(editor)) {
          // one at a time: paths move with each
        }
      })
      Editor.normalize(editor, { force: true })
      if (operations === before) {
        break
      }
    }
  } finally {
    editor.apply = apply
  }
  return operations > 0
}

// An element of an older type given the type of now. Its type is an attribute
// in the field, so the element stays, and with it its id and what is anchored
// in it.
function renameAliases(editor: Editor, aliases: Map<string, string>) {
  if (!aliases.size) {
    return
  }
  for (const [node, path] of Node.elements(editor)) {
    const type = aliases.get(node.type)
    if (type) {
      Transforms.setNodes(editor, { type }, { at: path })
    }
  }
}

// Every element an id, as the editor gives every element it makes one: an
// element without is matched to others' copies by its place alone
function giveIds(editor: Editor) {
  const missing = [...Node.elements(editor)].filter(([node]) => typeof node.id !== 'string')
  for (const [, path] of missing) {
    Transforms.setNodes(editor, { id: newIdFor(editor) }, { at: path })
  }
}

/** Puts right the first element whose id an earlier one has; returns whether there was one */
function makeIdsUnique(editor: Editor): boolean {
  const seen = new Map<string, string>()
  for (const [node, path] of Node.elements(editor)) {
    if (typeof node.id !== 'string') {
      continue
    }
    const hash = hashNode(node)
    const first = seen.get(node.id)
    if (first === undefined) {
      seen.set(node.id, hash)
      continue
    }
    if (first === hash) {
      // What held only the copy is then empty, and its own rules remove it
      Transforms.removeNodes(editor, { at: path })
    } else {
      Transforms.setNodes(editor, { id: newIdFor(editor) }, { at: path })
    }
    return true
  }
  return false
}
