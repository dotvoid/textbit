// Typed documents: a document's content is one tree, described by its type's
// schema, which client and server both read. Rich text is one kind of field.
//
// In Y.js 14 an object is a node whose fields are attributes: a single value
// is the attribute itself (last writer wins, one value on every client); a
// text field, an object or a list is a node held in the attribute. A list's
// items are child nodes ordered by a position attribute, never moved, so text
// inside an item keeps its identity, and what is anchored in it, when the
// list is reordered. Text fields are created with their parent, never on first
// use: two clients creating the same one at once would lose one's text.
import * as Y from '@y/y'
import * as delta from 'lib0/delta'
import { fieldToValue, seedField } from '@dotvoid/textbit/headless'
import { positionBetween } from './positions'
import type { Descendant } from 'slate'

export * from './comments'
export * from './attributions'

export type ScalarKind = 'string' | 'number' | 'boolean' | 'date' | 'dateTime' | 'id'

export interface ScalarField {
  kind: ScalarKind | 'oneOf'
  /** For `oneOf`: the values allowed */
  values?: readonly (string | number)[]
  optional?: boolean
}

export interface TextField {
  kind: 'text'
  /** The name of the plugin configuration editors use for it, e.g. `'singleLine'` */
  plugins?: string
}

export interface ObjectField {
  kind: 'object'
  fields: Record<string, Field>
}

export interface ListField {
  kind: 'list'
  of: ObjectField
  /** The field of each item that is its id, unique in the list */
  key: string
}

export type Field = ScalarField | TextField | ObjectField | ListField

export const string = (options: { optional?: boolean } = {}): ScalarField => ({ kind: 'string', ...options })
export const number = (options: { optional?: boolean } = {}): ScalarField => ({ kind: 'number', ...options })
export const boolean = (options: { optional?: boolean } = {}): ScalarField => ({ kind: 'boolean', ...options })
/** A day, as `2026-12-01` */
export const date = (options: { optional?: boolean } = {}): ScalarField => ({ kind: 'date', ...options })
/** A moment, as `2026-12-01T09:30Z` or `2026-12-01T10:30:00+01:00`: always with its zone */
export const dateTime = (options: { optional?: boolean } = {}): ScalarField =>
  ({ kind: 'dateTime', ...options })
export const id = (): ScalarField => ({ kind: 'id' })
/** One of the values given: strings or numbers */
export const oneOf = (
  values: readonly (string | number)[],
  options: { optional?: boolean } = {}
): ScalarField => ({ kind: 'oneOf', values, ...options })
export const text = (options: { plugins?: string } = {}): TextField => ({ kind: 'text', ...options })
export const object = (fields: Record<string, Field>): ObjectField => ({ kind: 'object', fields })
export const list = (of: ObjectField, options: { key: string }): ListField => ({ kind: 'list', of, key: options.key })

/** A document type: its content, and the layers beside it it uses */
export interface TypeDefinition {
  name: string
  content: ObjectField
  /** Record kinds this type keeps, by name */
  records?: Record<string, { description?: string }>
  comments?: boolean
  suggestions?: boolean
  history?: boolean
}

export function defineType(name: string, definition: Omit<TypeDefinition, 'name'>): TypeDefinition {
  checkNames(definition.content, [])
  return { name, ...definition }
}

// Field names that paths can name: no dots, which separate them, and no `#`,
// which starts a list item's key
function checkNames(schema: ObjectField, at: string[]) {
  for (const [key, field] of Object.entries(schema.fields)) {
    if (key.includes('.') || key.startsWith('#') || key === '') {
      throw new Error(`y-quorum: the field name ${JSON.stringify([...at, key].join('.'))} may not hold a dot or start with #`)
    }
    if (field.kind === 'object') {
      checkNames(field, [...at, key])
    } else if (field.kind === 'list') {
      checkNames(field.of, [...at, key])
    }
  }
}

/** Where a node is in a document: attribute keys, and `#id` for list items */
export type Path = string[]

/** The positions of list items: fractional, so an item goes between any two */
export const POSITION = '_pos'

/**
 * Fills a new document's content from initial values: every field of the
 * schema is created, text fields included, empty where no value is given.
 * Throws, writing nothing, when a value does not fit its field, a required
 * one is missing or a key is not a field of the type. With `check: false`,
 * for content kept from before the type changed, what fits is written and
 * what does not is left out or kept as it is, for `fieldIssues` to find.
 */
export function createContent(
  root: Y.Node,
  schema: ObjectField,
  initial: Record<string, unknown> = {},
  options: { check?: boolean } = {}
): void {
  if (options.check !== false) {
    refuse(valueIssue(schema, initial))
  }
  const doc = root.doc
  const fill = () => fillObject(root, schema, initial)
  if (doc) {
    doc.transact(fill)
  } else {
    fill()
  }
}

function fillObject(node: Y.Node, schema: ObjectField, values: Record<string, unknown>) {
  // First the attributes, nodes created empty; then what they hold, once they
  // are part of the document
  let d: delta.DeltaBuilderAny = delta.create()
  for (const [key, field] of Object.entries(schema.fields)) {
    const value = values[key]
    if (field.kind === 'text') {
      d = d.setAttr(key, new Y.Node('text'))
    } else if (field.kind === 'object') {
      d = d.setAttr(key, new Y.Node('object'))
    } else if (field.kind === 'list') {
      d = d.setAttr(key, new Y.Node('list'))
    } else if (value !== undefined) {
      d = d.setAttr(key, value)
    }
  }
  node.applyDelta(d.done())
  for (const [key, field] of Object.entries(schema.fields)) {
    const value = values[key]
    const child = node.getAttr(key)
    if (!(child instanceof Y.Node)) {
      continue
    }
    if (field.kind === 'text' && Array.isArray(value) && value.length) {
      seedField(child, value as Descendant[])
    } else if (field.kind === 'object') {
      fillObject(child, field, isRecord(value) ? value : {})
    } else if (field.kind === 'list' && Array.isArray(value)) {
      let previous: string | undefined
      // Items that are not objects with their key are left out, as a value
      // of the wrong kind is: nothing is half written
      for (const item of value) {
        if (isRecord(item) && typeof item[field.key] === 'string' && item[field.key] !== '') {
          previous = between(previous, undefined)
          insertItem(child, field, item, previous)
        }
      }
    }
  }
}

/** Adds an item to a list, with all its fields, at a position */
export function addItem(listNode: Y.Node, schema: ListField, values: Record<string, unknown>, position?: string): Y.Node {
  const key = values[schema.key]
  if (typeof key !== 'string' || !key) {
    throw new Error(`y-quorum: a list item needs its key, ${schema.key}`)
  }
  refuse(valueIssue(schema.of, values))
  return insertItem(listNode, schema, values, position)
}

// An item as given, its values unchecked
function insertItem(listNode: Y.Node, schema: ListField, values: Record<string, unknown>, position?: string): Y.Node {
  const at = position ?? between(lastPosition(listNode), undefined)
  let item: Y.Node | undefined
  const add = () => {
    listNode.applyDelta(delta.create().retain(listNode.length).insert([delta.create('item', { [POSITION]: at }).done()]).done())
    const added = listNode.get(listNode.length - 1)
    if (!(added instanceof Y.Node)) {
      throw new Error('y-quorum: the list item was not created')
    }
    // The item and everything in it in one change: never an item without its fields
    fillObject(added, schema.of, values)
    item = added
  }
  if (listNode.doc) {
    listNode.doc.transact(add)
  } else {
    add()
  }
  return item!
}

/** A list's items, as shown: by position, then by key */
export function itemsOf(listNode: Y.Node, schema?: ListField): Y.Node[] {
  const items: Y.Node[] = []
  for (let i = 0; i < listNode.length; i++) {
    const item = listNode.get(i)
    if (item instanceof Y.Node) {
      items.push(item)
    }
  }
  const keyOf = (item: Y.Node) => String(item.getAttr(schema?.key ?? 'id') ?? '')
  const order = (a: Y.Node, b: Y.Node) => {
    const pa = String(a.getAttr(POSITION) ?? '')
    const pb = String(b.getAttr(POSITION) ?? '')
    if (pa !== pb) {
      return pa < pb ? -1 : 1
    }
    return keyOf(a) < keyOf(b) ? -1 : keyOf(a) > keyOf(b) ? 1 : 0
  }
  // Items are mostly added at the end, so they are mostly in order already:
  // sorted only when they are not
  for (let i = 1; i < items.length; i++) {
    if (order(items[i - 1], items[i]) > 0) {
      return items.sort(order)
    }
  }
  return items
}

function lastPosition(listNode: Y.Node): string | undefined {
  const items = itemsOf(listNode)
  const last = items[items.length - 1]
  return last ? String(last.getAttr(POSITION)) : undefined
}

/**
 * A position between two others, for ordering list items without moving
 * them: a fractional index, with a random tail so two people inserting at one
 * place at once get two positions. Given two at one place, it is after both.
 */
export function between(before?: string, after?: string): string {
  return positionBetween(before, after)
}

/** A document's content as JSON: text fields as textbit values, lists as arrays in order */
export function toJSON(node: Y.Node, schema: ObjectField): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, field] of Object.entries(schema.fields)) {
    const value = node.getAttr(key)
    out[key] = fieldToJSON(value, field)
  }
  return out
}

function fieldToJSON(value: unknown, field: Field): unknown {
  if (field.kind === 'text') {
    return value instanceof Y.Node ? fieldToValue(value) : []
  }
  if (field.kind === 'object') {
    return value instanceof Y.Node ? toJSON(value, field) : {}
  }
  if (field.kind === 'list') {
    return value instanceof Y.Node ? itemsOf(value, field).map((item) => toJSON(item, field.of)) : []
  }
  return value
}

/** The node or value at a path, and the schema of what is there */
export function resolvePath(root: Y.Node, schema: ObjectField, path: Path): { value: unknown, field: Field } | undefined {
  let value: unknown = root
  let field: Field = schema
  for (const segment of path) {
    if (field.kind === 'object' && value instanceof Y.Node) {
      const next: Field | undefined = field.fields[segment]
      if (!next) {
        return undefined
      }
      value = value.getAttr(segment)
      field = next
    } else if (field.kind === 'list' && value instanceof Y.Node && segment.startsWith('#')) {
      const key = segment.slice(1)
      const keyField = field.key
      value = itemsOf(value, field).find((item) => item.getAttr(keyField) === key)
      field = field.of
    } else {
      return undefined
    }
  }
  return { value, field }
}

/** The values at dot paths, as JSON: what a list watching documents shows */
export function projection(
  root: Y.Node,
  schema: ObjectField,
  paths: ReadonlyArray<string | Path>
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const path of paths) {
    const segments = typeof path === 'string' ? path.split('.') : path
    const resolved = resolvePath(root, schema, segments)
    out[pathKey(path)] = resolved ? fieldToJSON(resolved.value, resolved.field) : undefined
  }
  return out
}

/**
 * The key a path's value goes by in a projection: a dot path as it is, a
 * path of segments joined with dots. Segments are for list keys that hold a
 * dot themselves, such as `['images', '#a.jpg', 'caption']`.
 */
export function pathKey(path: string | Path): string {
  return typeof path === 'string' ? path : path.join('.')
}

/**
 * Where a node is in the document, as a path. Inside a text field the path
 * ends at the field: everything below it is the field's text.
 */
export function pathOf(node: Y.Node, root: Y.Node, schema: ObjectField): Path | undefined {
  const chain: Y.Node[] = []
  let current: Y.Node | null = node
  while (current && current !== root) {
    chain.unshift(current)
    current = current.parent
  }
  if (current !== root) {
    return undefined
  }
  const path: Path = []
  let field: Field = schema
  for (const step of chain) {
    if (field.kind === 'object') {
      const key = keyInParent(step)
      const next: Field | undefined = key !== null ? field.fields[key] : undefined
      if (key === null || !next) {
        return undefined
      }
      path.push(key)
      field = next
      if (field.kind === 'text') {
        return path // what is below is the field's text
      }
    } else if (field.kind === 'list') {
      path.push(`#${String(step.getAttr(field.key) ?? '?')}`)
      field = field.of
    } else {
      return path
    }
  }
  return path
}

/** What a document holds that its type does not allow, outside its text */
export interface FieldIssue {
  path: Path
  /**
   * `value`: a plain value of the wrong kind, or none where one is required;
   * `slot`: no text field, object or list where the type has one; `key`: a
   * list item without its key, or with the key of an item before it;
   * `unknown`: an attribute that is not a field of the type
   */
  code: 'value' | 'slot' | 'key' | 'unknown'
  message: string
  /** For `key`: the item */
  item?: Y.Node
}

/** Whether a plain value fits its field. Nothing given fits an optional field only. */
export function valueFits(field: ScalarField, value: unknown): boolean {
  if (value === undefined) {
    return field.optional === true
  }
  switch (field.kind) {
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'boolean':
      return typeof value === 'boolean'
    case 'date':
      return typeof value === 'string' && DAY.test(value) && isDate(value)
    case 'dateTime':
      return typeof value === 'string' && MOMENT.test(value) && isDate(value)
    case 'id':
      return typeof value === 'string' && value.length > 0
    case 'oneOf':
      return (typeof value === 'string' || typeof value === 'number') &&
        (field.values ?? []).includes(value)
  }
}

// An ISO 8601 date, with a time or without
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(T(\d{2}):(\d{2})(:(\d{2})(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/
// A day alone, and a moment: a time is never without its zone
const DAY = /^\d{4}-\d{2}-\d{2}$/
const MOMENT = /T.*(Z|[+-]\d{2}:\d{2})$/

// A day the calendar has, at a time the clock has: not 31 February
function isDate(value: string): boolean {
  const parts = ISO_DATE.exec(value)
  if (!parts) {
    return false
  }
  const [year, month, day] = [Number(parts[1]), Number(parts[2]), Number(parts[3])]
  const date = new Date(Date.UTC(year, month - 1, day))
  const calendar = date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  const clock = parts[4] === undefined ||
    (Number(parts[5]) < 24 && Number(parts[6]) < 60 && Number(parts[8] ?? 0) < 60)
  return calendar && clock && !Number.isNaN(Date.parse(value))
}

/**
 * What a document's content holds that its type does not allow, but in its
 * text fields, whose rules are textbit's: plain values of the wrong kind,
 * fields that are not what the type says, list items without a key or with
 * one an earlier item has. Items in the order they are shown.
 */
export function fieldIssues(root: Y.Node, schema: ObjectField): FieldIssue[] {
  const issues: FieldIssue[] = []
  checkObject(root, schema, [], issues)
  return issues
}

function checkObject(
  node: Y.Node,
  schema: ObjectField,
  path: Path,
  issues: FieldIssue[],
  item = false
) {
  for (const key of Object.keys(node.getAttrs())) {
    if (!(key in schema.fields) && !(item && key === POSITION)) {
      const at = [...path, key]
      issues.push({ path: at, code: 'unknown', message: `${at.join('.')} is not a field of the type` })
    }
  }
  for (const [key, field] of Object.entries(schema.fields)) {
    const value = node.getAttr(key)
    const at = [...path, key]
    if (field.kind === 'text' || field.kind === 'object' || field.kind === 'list') {
      if (!(value instanceof Y.Node)) {
        issues.push({ path: at, code: 'slot', message: `${at.join('.')} must be ${a(field.kind)}` })
      } else if (field.kind === 'object') {
        checkObject(value, field, at, issues)
      } else if (field.kind === 'list') {
        checkList(value, field, at, issues)
      }
    } else if (!valueFits(field, value)) {
      const message = `${at.join('.')} must be ${expected(field)}`
      issues.push({ path: at, code: 'value', message })
    }
  }
}

function checkList(node: Y.Node, schema: ListField, path: Path, issues: FieldIssue[]) {
  const seen = new Set<string>()
  for (const item of itemsOf(node, schema)) {
    const key = item.getAttr(schema.key)
    if (typeof key !== 'string' || !key || seen.has(key)) {
      const message = typeof key === 'string' && key
        ? `${path.join('.')} has more than one item ${key}`
        : `${path.join('.')} has an item without its ${schema.key}`
      issues.push({ path: [...path, `#${String(key ?? '?')}`], code: 'key', message, item })
      continue
    }
    seen.add(key)
    checkObject(item, schema.of, [...path, `#${key}`], issues, true)
  }
}

function a(kind: 'text' | 'object' | 'list'): string {
  return kind === 'text' ? 'a text field' : kind === 'object' ? 'an object' : 'a list'
}

function expected(field: ScalarField): string {
  if (field.kind === 'oneOf') {
    return `one of ${(field.values ?? []).map((value) => JSON.stringify(value)).join(', ')}`
  }
  if (field.kind === 'date') {
    return 'a date, such as 2026-12-01'
  }
  if (field.kind === 'dateTime') {
    return 'a date and time with its zone, such as 2026-12-01T09:30Z'
  }
  return field.kind === 'id' ? 'an id' : `a ${field.kind}`
}

/**
 * Why a JSON value does not fit its field, or nothing when it does: a plain
 * value of the wrong kind, a required one missing, a key that is not a field,
 * a list item without its key or with one an item before it has. Text is
 * checked to be a list of blocks; what is in it is textbit's to judge.
 */
export function valueIssue(field: Field, value: unknown, path: Path = []): string | undefined {
  const at = path.length ? path.join('.') : 'the value'
  if (field.kind === 'text') {
    return value === undefined || Array.isArray(value) ? undefined : `${at} must be a list of blocks`
  }
  if (field.kind === 'object') {
    if (value === undefined) {
      return valueIssue(field, {}, path)
    }
    if (!isRecord(value)) {
      return `${at} must be an object`
    }
    const unknown = Object.keys(value).find((key) => !(key in field.fields))
    if (unknown !== undefined) {
      return `${[...path, unknown].join('.')} is not a field of the type`
    }
    for (const [key, inner] of Object.entries(field.fields)) {
      const issue = valueIssue(inner, value[key], [...path, key])
      if (issue) {
        return issue
      }
    }
    return undefined
  }
  if (field.kind === 'list') {
    if (value === undefined) {
      return undefined
    }
    if (!Array.isArray(value)) {
      return `${at} must be a list`
    }
    const seen = new Set<string>()
    for (const item of value) {
      const key = isRecord(item) ? item[field.key] : undefined
      if (typeof key !== 'string' || !key) {
        return `${at} has an item without its ${field.key}`
      }
      if (seen.has(key)) {
        return `${at} has more than one item ${key}`
      }
      seen.add(key)
      const issue = valueIssue(field.of, item, [...path, `#${key}`])
      if (issue) {
        return issue
      }
    }
    return undefined
  }
  if (value === undefined && !field.optional) {
    return `${at} is required`
  }
  return valueFits(field, value) ? undefined : `${at} must be ${expected(field)}`
}

function refuse(issue: string | undefined) {
  if (issue) {
    throw new Error(`y-quorum: ${issue}`)
  }
}

/**
 * Writes one field of an object from JSON, as `createContent` fills it: a text
 * field, object or list as a new node holding the value, a plain value as it
 * is, nothing given removing an optional one. Throws, writing nothing, when
 * the value does not fit, or when the field is a text field, object or list
 * that is there already: replacing it would lose what others write in it at
 * the same time. Change what it holds instead.
 */
export function writeField(node: Y.Node, key: string, field: Field, value: unknown): void {
  refuse(valueIssue(field, value, [key]))
  const structural = field.kind === 'text' || field.kind === 'object' || field.kind === 'list'
  if (structural && node.getAttr(key) instanceof Y.Node) {
    throw new Error(`y-quorum: ${key} is there already; change what it holds instead`)
  }
  const write = () => {
    const plain = field.kind !== 'text' && field.kind !== 'object' && field.kind !== 'list'
    if (value === undefined && plain) {
      node.deleteAttr(key)
      return
    }
    fillObject(node, { kind: 'object', fields: { [key]: field } }, { [key]: value })
  }
  if (node.doc) {
    node.doc.transact(write)
  } else {
    write()
  }
}

// The attribute a node is held in, or null when it is a child in a list:
// found among its parent's attributes, as Y.js has no public way to ask
function keyInParent(node: Y.Node): string | null {
  const parent = node.parent
  if (!parent) {
    return null
  }
  for (const [key, value] of Object.entries(parent.getAttrs() as Record<string, unknown>)) {
    if (value === node) {
      return key
    }
  }
  return null
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
