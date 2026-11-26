// Sets, JSON, null and rules on values
import { describe, expect, it } from 'vitest'
import * as Y from '@y/y'
import {
  createContent, fieldIssues, json, number, object, ruleIssues, set, string, toJSON, valueIssue, writeField,
  type StandardSchema
} from '../lib/model'

// A rule as Zod, Valibot or ArkType make one, written by hand
const atMost = (most: number): StandardSchema => ({
  '~standard': {
    version: 1,
    vendor: 'test',
    validate: (value) => typeof value === 'number' && value <= most
      ? { value }
      : { issues: [{ message: `at most ${most}` }] }
  }
})

const schema = object({
  tags: set(),
  roles: set({ values: ['writer', 'editor'] }),
  shape: json({ optional: true }),
  deadline: string({ nullable: true }),
  words: number({ optional: true, schema: atMost(1000) })
})

const made = (initial: Record<string, unknown>) => {
  const doc = new Y.Doc()
  createContent(doc.get('content'), schema, initial)
  return doc
}

describe('a set', () => {
  it('holds strings, each there or not, read in order', () => {
    const doc = made({ tags: ['winter', 'harbour'], roles: ['writer'], deadline: null })
    expect(toJSON(doc.get('content'), schema)).toMatchObject({ tags: ['harbour', 'winter'], roles: ['writer'] })
  })

  it('merges two people adding and removing different strings at once', () => {
    const doc = made({ tags: ['winter'], roles: [], deadline: null })
    const other = new Y.Doc()
    Y.applyUpdate(other, Y.encodeStateAsUpdate(doc))
    const tags = (d: Y.Doc) => d.get('content').getAttr('tags') as Y.Node
    tags(doc).setAttr('harbour', true)
    tags(other).deleteAttr('winter')
    tags(other).setAttr('night', true)
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(other))
    expect(toJSON(doc.get('content'), schema).tags).toEqual(['harbour', 'night'])
  })

  it('refuses strings it does not allow', () => {
    expect(valueIssue(schema, { roles: ['owner'], deadline: null })).toMatch(/roles: "owner" is not one of/)
    expect(valueIssue(schema, { tags: [1], deadline: null })).toMatch(/list of strings/)
  })
})

describe('JSON and null', () => {
  it('keeps a JSON value whole, and null where a field allows it', () => {
    const doc = made({ shape: { type: 'Point', coordinates: [18.07, 59.33] }, deadline: null })
    expect(toJSON(doc.get('content'), schema)).toMatchObject({
      shape: { type: 'Point', coordinates: [18.07, 59.33] }, deadline: null
    })
    expect(fieldIssues(doc.get('content'), schema)).toEqual([])
  })

  it('refuses what is not plain JSON, and null where it is not allowed', () => {
    expect(valueIssue(schema, { shape: new Date(), deadline: null })).toMatch(/shape must be plain JSON/)
    expect(valueIssue(schema, { deadline: null, words: null })).toMatch(/words must be a number/)
    expect(valueIssue(schema, { deadline: 'tomorrow' })).toBeUndefined()
    // JSON's own null is JSON
    expect(valueIssue(schema, { deadline: null, shape: null })).toBeUndefined()
    const doc = made({ deadline: 'tomorrow' })
    writeField(doc.get('content'), 'deadline', schema.fields.deadline, null)
    expect(toJSON(doc.get('content'), schema).deadline).toBeNull()
  })
})

describe('rules on values', () => {
  it('are checked as JSON, on the fields a change touches, or all of them', async () => {
    const doc = made({ deadline: null, words: 1200 })
    expect(await ruleIssues(doc.get('content'), schema)).toEqual([{ path: ['words'], message: 'words: at most 1000' }])
    expect(await ruleIssues(doc.get('content'), schema, [['tags']])).toEqual([])
    // A rule on the whole content sees everything below it
    const whole = object(schema.fields, { schema: {
      '~standard': { version: 1, vendor: 'test', validate: (value) => ({ issues: [{ message: `no: ${Object.keys(value as object).length}` }] }) }
    } })
    expect(await ruleIssues(doc.get('content'), whole, [['words']])).toContainEqual({ path: [], message: 'no: 5' })
  })
})
