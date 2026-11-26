// Types read from a type's definition: what an app reads and what it makes
import { describe, expectTypeOf, it } from 'vitest'
import type { Descendant } from 'slate'
import {
  boolean, date, defineType, id, json, list, number, object, oneOf, set, string, text,
  type ContentOf, type InitialOf, type JSONValue
} from '../lib/model'

const plan = defineType('example/plan', {
  content: object({
    title: text(),
    status: oneOf(['draft', 'published']),
    due: date({ optional: true }),
    deadline: string({ nullable: true }),
    words: number({ optional: true }),
    done: boolean(),
    tags: set(),
    desk: set({ values: ['news', 'sport'] }),
    settings: json({ optional: true }),
    meta: object({ slug: string() }),
    tasks: list(object({ id: id(), title: text() }), { key: 'id' })
  })
})

type Plan = ContentOf<typeof plan>

describe('a type’s content as JSON', () => {
  it('has each field’s kind, optional ones maybe absent', () => {
    expectTypeOf(plan.name).toBeString()
    expectTypeOf<Plan['title']>().toEqualTypeOf<Descendant[]>()
    expectTypeOf<Plan['status']>().toEqualTypeOf<'draft' | 'published'>()
    expectTypeOf<Plan['due']>().toEqualTypeOf<string | undefined>()
    expectTypeOf<Plan['deadline']>().toEqualTypeOf<string | null>()
    expectTypeOf<Plan['words']>().toEqualTypeOf<number | undefined>()
    expectTypeOf<Plan['done']>().toEqualTypeOf<boolean>()
    expectTypeOf<Plan['tags']>().toEqualTypeOf<string[]>()
    expectTypeOf<Plan['desk']>().toEqualTypeOf<Array<'news' | 'sport'>>()
    expectTypeOf<Plan['settings']>().toEqualTypeOf<JSONValue | undefined>()
    expectTypeOf<Plan['meta']>().toEqualTypeOf<{ slug: string }>()
    expectTypeOf<Plan['tasks']>().toEqualTypeOf<Array<{ id: string, title: Descendant[] }>>()
  })

  it('when made, may leave out what is made empty', () => {
    expectTypeOf<{ status: 'draft', deadline: null, done: false }>().toMatchTypeOf<InitialOf<typeof plan>>()
    // What is required stays required
    expectTypeOf<{ deadline: null, done: false }>().not.toMatchTypeOf<InitialOf<typeof plan>>()
    expectTypeOf<{ status: 'gone', deadline: null, done: false }>().not.toMatchTypeOf<InitialOf<typeof plan>>()
  })
})
