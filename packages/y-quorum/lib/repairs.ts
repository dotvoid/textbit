// What the owner of a document puts right, and what it refuses.
//
// A person's write is never refused for its shape: refusing a CRDT update
// throws away their typing. Two people's valid changes at once can still merge
// into a shape neither made, which no single write shows: so the owner, and
// only the owner, repairs afterwards. Text fields by textbit's rules (the same
// ones an editor applies to its own changes), plain fields back to their last
// valid value, list items with a key an earlier one has a key of their own.
// Only what the noted writes broke is repaired: a problem that was there
// before, such as a value written before its field changed kind, is left.
//
// An agent's or code's write is checked first instead, on the shadow copy, and
// refused when it adds a problem: they can be told and try again.
import * as Y from '@y/y'
import {
  fieldToValue, repairField, validate, type TBPluginDefinition
} from '@dotvoid/textbit/headless'
import type { Principal } from '@dotvoid/y-quorum-client/protocol'
import {
  fieldIssues,
  itemsOf,
  projection,
  resolvePath,
  writeField,
  type Field,
  type FieldIssue,
  type ObjectField,
  type Path,
  type TextField,
  valueFits
} from '@dotvoid/y-quorum-client/model'

/** Who repairs, in the log and the history: the server, never a person */
export const REPAIRER: Principal = { kind: 'service', id: 'y-quorum', name: 'y-quorum' }

/** Plugins by the name a text field gives in `text({ plugins })` */
export type PluginSets = Record<string, TBPluginDefinition[]>

/** A text field's plugins: its set, else the default, else core's alone */
export function pluginsFor(
  field: TextField,
  plugins: PluginSets | undefined
): TBPluginDefinition[] {
  return plugins?.[field.plugins ?? 'default'] ?? plugins?.default ?? []
}

const keyOf = (path: Path) => path.join('\u0000')
const issueKey = (issue: FieldIssue) => `${issue.code}\u0000${keyOf(issue.path)}`

/** The text fields a write's paths end at, by path */
export function textFieldsAt(root: Y.Node, schema: ObjectField, paths: Path[]): Map<string, Path> {
  const found = new Map<string, Path>()
  for (const path of paths) {
    const resolved = resolvePath(root, schema, path)
    if (resolved?.field.kind === 'text' && resolved.value instanceof Y.Node) {
      found.set(keyOf(path), path)
    }
  }
  return found
}

/**
 * Why an agent's or code's write may not be stored: a problem in the content
 * after it that was not there before, outside the text or in a text field it
 * changed. Nothing when it adds none.
 */
export function checkWrite(
  before: Y.Node,
  after: Y.Node,
  schema: ObjectField,
  paths: Path[],
  plugins: PluginSets | undefined
): string | undefined {
  const had = new Set(fieldIssues(before, schema).map(issueKey))
  const added = fieldIssues(after, schema).find((issue) => !had.has(issueKey(issue)))
  if (added) {
    return added.message
  }
  for (const path of textFieldsAt(after, schema, paths).values()) {
    const field = resolvePath(after, schema, path)!.field as TextField
    const errors = (node: unknown) => node instanceof Y.Node
      ? validate(fieldToValue(node), pluginsFor(field, plugins))
        .filter((issue) => issue.severity === 'error')
      : []
    const known = new Set(errors(resolvePath(before, schema, path)?.value)
      .map((issue) => `${issue.code}\u0000${issue.id ?? ''}`))
    const fresh = errors(resolvePath(after, schema, path)!.value)
      .find((issue) => !known.has(`${issue.code}\u0000${issue.id ?? ''}`))
    if (fresh) {
      return `${path.join('.')}: ${fresh.message}`
    }
  }
  return undefined
}

/** What the owner has to repair, gathered from people's writes until it does */
export class Repairs {
  /** Text fields people changed */
  readonly text = new Map<string, Path>()
  /** Plain fields a person's write broke, with what they held before it */
  readonly previous = new Map<string, unknown>()
  /** List items a write gave a key another item has, or took the key of, by their ids */
  readonly items = new Set<string>()
  /** The keys list items had before a write changed them, by the items' ids */
  readonly keys = new Map<string, string>()
  /** Whether a write left list keys or fields to put right */
  plain = false

  get isEmpty(): boolean {
    return !this.text.size && !this.plain
  }

  /**
   * Notes what a person's write needs: the text fields it changed, and the
   * plain fields it broke, with the value each had before it
   */
  note(before: Y.Node, after: Y.Node, schema: ObjectField, paths: Path[]) {
    for (const [key, path] of textFieldsAt(after, schema, paths)) {
      this.text.set(key, path)
    }
    const had = new Set(fieldIssues(before, schema).map(issueKey))
    for (const issue of fieldIssues(after, schema)) {
      if (had.has(issueKey(issue))) {
        continue
      }
      this.plain = true
      const key = keyOf(issue.path)
      if (issue.code === 'key') {
        this.noteKeys(before, after, schema, issue)
        continue
      }
      if (!this.previous.has(key)) {
        const dotted = issue.path.join('.')
        this.previous.set(key, projection(before, schema, [dotted])[dotted])
      }
    }
  }

  // The items of a list with a key problem, and the keys the write changed
  private noteKeys(before: Y.Node, after: Y.Node, schema: ObjectField, issue: FieldIssue) {
    const list = issue.item?.parent
    const field = resolvePath(after, schema, issue.path.slice(0, -1))?.field
    if (!issue.item || !(list instanceof Y.Node) || field?.kind !== 'list') {
      return
    }
    this.items.add(idOf(issue.item))
    for (const item of itemsOf(list, field)) {
      const id = idOf(item)
      const was = counterpart(item, before.doc!)?.getAttr(field.key)
      if (typeof was === 'string' && was && was !== item.getAttr(field.key) && !this.keys.has(id)) {
        this.keys.set(id, was)
      }
    }
  }

  /** Takes what was noted, leaving nothing */
  take(): RepairWork {
    const taken = {
      text: [...this.text.values()],
      previous: new Map(this.previous),
      items: new Set(this.items),
      keys: new Map(this.keys)
    }
    this.text.clear()
    this.previous.clear()
    this.items.clear()
    this.keys.clear()
    this.plain = false
    return taken
  }
}

/** What the owner repairs, as noted from people's writes */
export interface RepairWork {
  text: Path[]
  previous: Map<string, unknown>
  items: Set<string>
  keys: Map<string, string>
}

// A node by its Y.js id, which every copy of the document shares
function idOf(node: Y.Node): string {
  const { type } = Y.createRelativePositionFromTypeIndex(node, node.length)
  return type ? `${type.client}:${type.clock}` : ''
}

// The same node in another copy of the document, if it was there
function counterpart(node: Y.Node, doc: Y.Doc): Y.Node | undefined {
  const position = Y.createRelativePositionFromTypeIndex(node, node.length)
  if (!position.type) {
    return undefined
  }
  const found = Y.createAbsolutePositionFromRelativePosition(position, doc)?.type
  return found instanceof Y.Node ? found : undefined
}

/**
 * Repairs a document's content where it is, in a copy of the document: plain
 * fields and list keys first, then the text fields given
 */
export function repair(
  root: Y.Node,
  schema: ObjectField,
  work: RepairWork,
  plugins: PluginSets | undefined,
  origin: object
): void {
  const doc = root.doc!
  doc.transact(() => {
    for (const issue of fieldIssues(root, schema)) {
      if (issue.code === 'key') {
        if (issue.item && work.items.has(idOf(issue.item))) {
          repairKey(root, schema, issue, issue.item, work.keys)
        }
        continue
      }
      // Only what a write broke: a problem older than the writes is left as it is
      if (!work.previous.has(keyOf(issue.path))) {
        continue
      }
      const parentPath = issue.path.slice(0, -1)
      const key = issue.path[issue.path.length - 1]
      const parent = parentPath.length
        ? resolvePath(root, schema, parentPath)
        : { value: root, field: schema }
      if (!(parent?.value instanceof Y.Node) || parent.field.kind !== 'object') {
        continue
      }
      const field: Field = parent.field.fields[key]
      const before = work.previous.get(keyOf(issue.path))
      writeField(parent.value, key, field, fits(field, before) ? before : emptyOf(field))
    }
  }, origin)
  for (const path of work.text) {
    const resolved = resolvePath(root, schema, path)
    if (resolved?.field.kind === 'text' && resolved.value instanceof Y.Node) {
      repairField(resolved.value, { plugins: pluginsFor(resolved.field, plugins), origin })
    }
  }
}

/**
 * Two items with one key, or one without: nothing is deleted. An item whose
 * key a write changed gets the one it had back, when no other item has it;
 * otherwise the later item gets a key of its own.
 */
function repairKey(root: Y.Node, schema: ObjectField, issue: FieldIssue, later: Y.Node, keys: Map<string, string>) {
  const list = later.parent
  const field = resolvePath(root, schema, issue.path.slice(0, -1))?.field
  if (!(list instanceof Y.Node) || field?.kind !== 'list') {
    return
  }
  const items = itemsOf(list, field)
  const keyOfItem = (item: Y.Node) => item.getAttr(field.key)
  const key = keyOfItem(later)
  const taken = (candidate: string, except?: Y.Node) =>
    items.some((item) => item !== except && keyOfItem(item) === candidate)
  if (typeof key === 'string' && key && !taken(key, later)) {
    return // put right already, by an earlier repair
  }
  const clashing = typeof key === 'string' && key
    ? items.filter((item) => item !== later && keyOfItem(item) === key)
    : []
  for (const item of [...clashing, later]) {
    const was = keys.get(idOf(item))
    if (was !== undefined && !taken(was, item)) {
      item.setAttr(field.key, was)
      return
    }
  }
  later.setAttr(field.key, freshKey(typeof key === 'string' && key ? key : 'item', (candidate) => taken(candidate)))
}

// A key no item has: the one given, numbered
function freshKey(base: string, taken: (key: string) => boolean): string {
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`
    if (!taken(candidate)) {
      return candidate
    }
  }
}

// Whether what a field held before a write can be written back: a value not
// given is, for a plain value, which is then removed
function fits(field: Field, value: unknown): boolean {
  if (field.kind === 'text' || field.kind === 'list') {
    return Array.isArray(value)
  }
  if (field.kind === 'object') {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
  }
  return valueFits(field, value)
}

// A field with nothing in it: an empty text field, object or list, a plain value not given
function emptyOf(field: Field): unknown {
  if (field.kind === 'text' || field.kind === 'list') {
    return []
  }
  return field.kind === 'object' ? {} : undefined
}
