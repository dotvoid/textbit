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

/** The kinds of plain value a field may hold */
export type ScalarKind = 'string' | 'number' | 'boolean' | 'date' | 'dateTime' | 'id' | 'json'

/**
 * A validator in the Standard Schema form, as Zod, Valibot and ArkType make
 * them: rules on a field's value the server applies to every write
 */
export interface StandardSchema {
  /** The part of the validator the server uses */
  readonly '~standard': {
    /** The version of the Standard Schema form */
    readonly version: 1
    /** The library that made it, e.g. `zod` */
    readonly vendor: string
    /** Checks a value: no issues when it fits */
    readonly validate: (value: unknown) => StandardResult | Promise<StandardResult>
  }
}

/** What a Standard Schema validator answers: the value, or what is wrong with it */
export type StandardResult =
  | {
    /** The value, as the validator read it */
    readonly value: unknown
    /** None: it fits */
    readonly issues?: undefined
  }
  | {
    /** What is wrong with it */
    readonly issues: ReadonlyArray<{
      /** What is wrong, in words */
      readonly message: string
    }>
  }

/** Rules on a field's value beyond its kind, any field: see `StandardSchema` */
interface Ruled {
  /** Rules on the value, checked by the server on every write */
  schema?: StandardSchema
}

/** A field holding one plain value: made with `string()`, `number()`, `oneOf()` and the rest */
export interface ScalarField extends Ruled {
  /** What it holds */
  kind: ScalarKind | 'oneOf'
  /** For `oneOf`: the values allowed */
  values?: readonly (string | number)[]
  /** It may be left without a value */
  optional?: boolean
  /** `null` is a value it may hold */
  nullable?: boolean
}

/** A rich text field, edited together in textbit: made with `text()` */
export interface TextField extends Ruled {
  /** Always `text` */
  kind: 'text'
  /** The name of the plugin configuration editors use for it, e.g. `'singleLine'` */
  plugins?: string
}

/** Named fields grouped together; a type's content is one: made with `object()` */
export interface ObjectField extends Ruled {
  /** Always `object` */
  kind: 'object'
  /** Its fields, by name: no dots, and not starting with `#` */
  fields: Record<string, Field>
}

/** Items of one shape, each with a key, in an order people can change: made with `list()` */
export interface ListField extends Ruled {
  /** Always `list` */
  kind: 'list'
  /** The shape of each item */
  of: ObjectField
  /** The field of each item that is its id, unique in the list */
  key: string
}

/**
 * Strings, each there or not: two people adding or removing different ones at
 * once both keep their change. As JSON, an array in order.
 */
export interface SetField extends Ruled {
  /** Always `set` */
  kind: 'set'
  /** The strings allowed, when only some are */
  values?: readonly string[]
}

/** Any field of a document type */
export type Field = ScalarField | TextField | ObjectField | ListField | SetField

/** Whether a field is a node of its own in the document, rather than a value */
export function isNode(field: Field): field is TextField | ObjectField | ListField | SetField {
  return field.kind === 'text' || field.kind === 'object' || field.kind === 'list' || field.kind === 'set'
}

/** What a plain field may be given */
export type ScalarOptions = {
  /** It may be left without a value */
  optional?: boolean
  /** `null` is a value it may hold */
  nullable?: boolean
  /** Rules on the value, checked by the server on every write */
  schema?: StandardSchema
}

/**
 * A plain field of a kind, keeping what it was given, `optional` and
 * `nullable` among it: so the type of its value can be read from it
 */
export type Scalar<K extends ScalarField['kind'], O extends ScalarOptions = object> =
  ScalarField & { kind: K } & O

/** A string */
export const string = <const O extends ScalarOptions = object>(options?: O): Scalar<'string', O> =>
  ({ kind: 'string', ...options }) as Scalar<'string', O>
/** A number */
export const number = <const O extends ScalarOptions = object>(options?: O): Scalar<'number', O> =>
  ({ kind: 'number', ...options }) as Scalar<'number', O>
/** True or false */
export const boolean = <const O extends ScalarOptions = object>(
  options?: O
): Scalar<'boolean', O> => ({ kind: 'boolean', ...options }) as Scalar<'boolean', O>
/** A day, as `2026-12-01` */
export const date = <const O extends ScalarOptions = object>(options?: O): Scalar<'date', O> =>
  ({ kind: 'date', ...options }) as Scalar<'date', O>
/** A moment, as `2026-12-01T09:30Z` or `2026-12-01T10:30:00+01:00`: always with its zone */
export const dateTime = <const O extends ScalarOptions = object>(
  options?: O
): Scalar<'dateTime', O> => ({ kind: 'dateTime', ...options }) as Scalar<'dateTime', O>
/** An id, such as a list item's key: a string that is never empty */
export const id = (): Scalar<'id'> => ({ kind: 'id' })
/** One of the values given: strings or numbers */
export const oneOf = <
  const V extends readonly (string | number)[],
  const O extends ScalarOptions = object
>(values: V, options?: O): Scalar<'oneOf', O> & { values: V } =>
  ({ kind: 'oneOf', values, ...options }) as Scalar<'oneOf', O> & { values: V }
/**
 * Any JSON, set whole: the last writer's value wins. For what is replaced,
 * not merged, such as a shape, settings or generated metadata.
 */
export const json = <const O extends ScalarOptions = object>(options?: O): Scalar<'json', O> =>
  ({ kind: 'json', ...options }) as Scalar<'json', O>
/** Strings, each there or not, merged per value: tags, aliases, roles */
export const set = <const O extends { values?: readonly string[], schema?: StandardSchema } = object>(
  options?: O
): SetField & O => ({ kind: 'set', ...options }) as SetField & O
/** Rich text, edited together; `plugins` names the editor configuration for it */
export const text = (options: { plugins?: string, schema?: StandardSchema } = {}): TextField =>
  ({ kind: 'text', ...options })
/** Named fields grouped together */
export const object = <const F extends Record<string, Field>>(
  fields: F,
  options: { schema?: StandardSchema } = {}
): ObjectField & { fields: F } => ({ kind: 'object', fields, ...options })
/** Items of one shape, each with its key, the field named by `key` */
export const list = <const Of extends ObjectField>(
  of: Of,
  options: { key: string, schema?: StandardSchema }
): ListField & { of: Of } => ({ kind: 'list', of, ...options })

/** Plain JSON */
export type JSONValue = string | number | boolean | null | JSONValue[] | { [key: string]: JSONValue }

type Flat<T> = { [K in keyof T]: T[K] } & {}
// The fields named, without the index signature `ObjectField` brings along
type Named<T> = { [K in keyof T as string extends K ? never : number extends K ? never : K]: T[K] }
/** The value of a plain field, by its kind */
export type Plain<F> =
  F extends { kind: 'oneOf', values: readonly (infer V)[] } ? V
    : F extends { kind: 'number' } ? number
      : F extends { kind: 'boolean' } ? boolean
        : F extends { kind: 'json' } ? JSONValue
          : string
/** The value of a set: its strings, of the kinds allowed */
export type Members<F> = F extends { values: readonly (infer V)[] } ? V[] : string[]

/**
 * A field's value as JSON: what `toJSON` reads and `createContent` takes. Text
 * is textbit's value, a set an array of its strings, a list an array of items.
 */
export type ValueOf<F> =
  F extends { kind: 'text' } ? Descendant[]
    : F extends { kind: 'object', fields: infer Fs } ? ObjectValue<Fs>
      : F extends { kind: 'list', of: infer Of } ? Array<ValueOf<Of>>
        : F extends { kind: 'set' } ? Members<F>
          : F extends { nullable: true } ? Plain<F> | null : Plain<F>

/** The value of an object field: its fields' values, the optional ones optional */
export type ObjectValue<All, Fs = Named<All>> = Flat<
  { -readonly [K in keyof Fs as Fs[K] extends { optional: true } ? never : K]: ValueOf<Fs[K]> } &
  { -readonly [K in keyof Fs as Fs[K] extends { optional: true } ? K : never]?: ValueOf<Fs[K]> }
>

/**
 * What a field takes when a document is made: like its value, but text fields,
 * objects, lists and sets may be left out, made empty
 */
export type Initial<F> =
  F extends { kind: 'object', fields: infer Fs } ? InitialObject<Fs>
    : F extends { kind: 'list', of: infer Of } ? Array<Initial<Of>>
      : ValueOf<F>
type Fillable<F> = F extends { optional: true } | { kind: 'text' | 'object' | 'list' | 'set' } ? true : false
type InitialObject<All, Fs = Named<All>> = Flat<
  { -readonly [K in keyof Fs as Fillable<Fs[K]> extends true ? never : K]: Initial<Fs[K]> } &
  { -readonly [K in keyof Fs as Fillable<Fs[K]> extends true ? K : never]?: Initial<Fs[K]> }
>

/** A type's content as JSON, as it is read: `type Plan = ContentOf<typeof plan>` */
export type ContentOf<T extends { content: ObjectField }> = ValueOf<T['content']>

/** What making a document of a type takes: text fields, objects, lists and sets may be left out */
export type InitialOf<T extends { content: ObjectField }> = Initial<T['content']>

/** A document type: its content, and the layers beside it it uses */
export interface TypeDefinition {
  /** Its name, e.g. `example/article`: documents name their type by it */
  name: string
  /** The fields of its content */
  content: ObjectField
  /** Record kinds this type keeps, by name */
  records?: Record<string, {
    /** What such a record is for, for people and agents reading it */
    description?: string
  }>
  /** Documents of the type have comment threads beside their content */
  comments?: boolean
  /** Documents of the type take suggestions, accepted or rejected by people */
  suggestions?: boolean
  /** The server keeps who wrote what, versions, and a history that can be checked */
  history?: boolean
}

/**
 * Defines a document type, for client and server alike. Throws for a field
 * name holding a dot or starting with `#`.
 */
export function defineType<const D extends Omit<TypeDefinition, 'name'>>(
  name: string,
  definition: D
): TypeDefinition & D {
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
 * one is missing or a key is not a field of the type.
 */
export function createContent(root: Y.Node, schema: ObjectField, initial: Record<string, unknown> = {}): void {
  refuse(valueIssue(schema, initial))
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
    } else if (field.kind === 'set') {
      d = d.setAttr(key, new Y.Node('set'))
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
    } else if (field.kind === 'set' && Array.isArray(value)) {
      for (const member of value) {
        if (typeof member === 'string') {
          child.setAttr(member, true)
        }
      }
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
  if (field.kind === 'set') {
    return value instanceof Y.Node ? membersOf(value) : []
  }
  return value
}

/** The strings a set holds, in order */
export function membersOf(node: Y.Node): string[] {
  return Object.entries(node.getAttrs() as Record<string, unknown>)
    .filter(([, there]) => there === true)
    .map(([member]) => member)
    .sort()
}

/** The node or value at a path, and the schema of what is there */
export function resolvePath(root: Y.Node, schema: ObjectField, path: Path): {
  /** What is there: a node for text, objects, lists and sets, else the value */
  value: unknown
  /** The field's schema */
  field: Field
} | undefined {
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
  /** Where it is */
  path: Path
  /**
   * `value`: a plain value of the wrong kind, or none where one is required;
   * `slot`: no text field, object or list where the type has one; `key`: a
   * list item without its key, or with the key of an item before it;
   * `unknown`: an attribute that is not a field of the type
   */
  code: 'value' | 'slot' | 'key' | 'unknown'
  /** What is wrong, in words */
  message: string
  /** For `key`: the item */
  item?: Y.Node
}

/** Whether a plain value fits its field. Nothing given fits an optional field only. */
export function valueFits(field: ScalarField, value: unknown): boolean {
  if (value === undefined) {
    return field.optional === true
  }
  if (value === null) {
    // JSON's own null is JSON; anywhere else, only where the field allows it
    return field.nullable === true || field.kind === 'json'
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
    case 'json':
      return isJSON(value)
  }
}

// Plain JSON: what survives a round trip through JSON.stringify unchanged
function isJSON(value: unknown): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return true
  }
  if (typeof value === 'number') {
    return Number.isFinite(value)
  }
  if (Array.isArray(value)) {
    return value.every(isJSON)
  }
  if (isRecord(value) && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.values(value).every(isJSON)
  }
  return false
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
    if (isNode(field)) {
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

function a(kind: 'text' | 'object' | 'list' | 'set'): string {
  return { text: 'a text field', object: 'an object', list: 'a list', set: 'a set' }[kind]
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
  const what = field.kind === 'id' ? 'an id' : field.kind === 'json' ? 'plain JSON' : `a ${field.kind}`
  return field.nullable ? `${what} or null` : what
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
  if (field.kind === 'set') {
    if (value === undefined) {
      return undefined
    }
    if (!Array.isArray(value) || value.some((member) => typeof member !== 'string')) {
      return `${at} must be a list of strings`
    }
    const outside = setIssue(field, value as string[])
    return outside ? `${at}: ${outside}` : undefined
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

/** Whether any field of a type has rules of its own (`schema`) */
export function hasRules(field: Field): boolean {
  if (field.schema) {
    return true
  }
  if (field.kind === 'object') {
    return Object.values(field.fields).some(hasRules)
  }
  return field.kind === 'list' && hasRules(field.of)
}

/** A field whose value breaks its rules */
export interface RuleIssue {
  /** The field */
  path: Path
  /** What the rule said, in words */
  message: string
}

/**
 * Where a document breaks the rules its type's fields carry (`schema`), by
 * field: those on the paths given, inside them and above them, or all of
 * them. Each field's value is checked as JSON.
 */
export async function ruleIssues(
  root: Y.Node, schema: ObjectField, paths?: readonly Path[]
): Promise<RuleIssue[]> {
  const issues: RuleIssue[] = []
  const within = (inner: Path, outer: Path) => outer.every((segment, index) => inner[index] === segment)
  const touched = (at: Path) => !paths || paths.some((path) => within(path, at) || within(at, path))
  const visit = async (value: unknown, field: Field, at: Path): Promise<void> => {
    if (!touched(at)) {
      return
    }
    if (field.schema) {
      const result = await field.schema['~standard'].validate(fieldToJSON(value, field))
      if (result.issues) {
        const message = result.issues.map((issue) => issue.message).join('; ') || 'Not allowed by the type'
        issues.push({ path: at, message: at.length ? `${at.join('.')}: ${message}` : message })
      }
    }
    if (field.kind === 'object' && value instanceof Y.Node) {
      for (const [key, inner] of Object.entries(field.fields)) {
        await visit(value.getAttr(key), inner, [...at, key])
      }
    } else if (field.kind === 'list' && value instanceof Y.Node) {
      for (const item of itemsOf(value, field)) {
        await visit(item, field.of, [...at, `#${String(item.getAttr(field.key))}`])
      }
    }
  }
  await visit(root, schema, [])
  return issues
}

/** Why strings may not be in a set, or nothing when they may */
export function setIssue(field: SetField, members: readonly string[]): string | undefined {
  const outside = field.values ? members.find((member) => !field.values!.includes(member)) : undefined
  if (outside !== undefined) {
    return `${JSON.stringify(outside)} is not one of ${field.values!.map((value) => JSON.stringify(value)).join(', ')}`
  }
  return members.some((member) => member === '') ? 'an empty string is not a member' : undefined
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
  const structural = isNode(field)
  if (structural && node.getAttr(key) instanceof Y.Node) {
    throw new Error(`y-quorum: ${key} is there already; change what it holds instead`)
  }
  const write = () => {
    const plain = !isNode(field)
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

/** Whether a value is a plain object, not an array or null */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
