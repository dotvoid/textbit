// Copies kept on the device, in IndexedDB
import { describe, expect, it } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'
import * as Y from '@y/y'
import { indexedDb, writtenIn } from '../lib/local'

const store = () => indexedDb({ indexedDB: new IDBFactory() })
const state = (words: string) => {
  const doc = new Y.Doc()
  const text = new Y.Node('text')
  doc.get('content').setAttr('body', text)
  text.insert(0, words)
  return Y.encodeStateAsUpdate(doc)
}
const copy = (states: Record<string, Uint8Array>, incarnation = 'i-1') =>
  ({ type: 'example/memo', incarnation, states, log: 3 })

describe('a person’s copies', () => {
  it('keeps a copy, merged with what another tab kept', async () => {
    const local = store()
    const alice = await local.open('person:alice')
    await alice.keep('news', 'm-1', copy({ content: state('one') }))
    await alice.keep('news', 'm-1', copy({ content: state('two') }))
    const { copy: kept } = await alice.read('news', 'm-1')
    const doc = new Y.Doc()
    Y.applyUpdate(doc, kept!.states.content!)
    // Both tabs' writes are there, neither overwrote the other
    expect(doc.store.clients.size).toBe(2)
    // Another incarnation replaces it
    await alice.keep('news', 'm-1', copy({ content: state('three') }, 'i-2'))
    const replaced = new Y.Doc()
    Y.applyUpdate(replaced, (await alice.read('news', 'm-1')).copy!.states.content!)
    expect(replaced.store.clients.size).toBe(1)
  })

  it('lists each tab’s unsent writers until that tab says they are stored', async () => {
    const local = store()
    const alice = await local.open('person:alice')
    await alice.keep('news', 'm-1', { ...copy({ content: state('one') }), writers: [{ client: 1, from: 0 }] })
    await alice.keep('news', 'm-1', { ...copy({ content: state('two') }), writers: [{ client: 2, from: 5 }] })
    expect((await alice.read('news', 'm-1')).copy?.writers).toEqual([{ client: 1, from: 0 }, { client: 2, from: 5 }])
    // The first tab's work is stored: only its writer goes
    await alice.keep('news', 'm-1', copy({ content: state('one') }), { stored: [1] })
    expect((await alice.read('news', 'm-1')).copy?.writers).toEqual([{ client: 2, from: 5 }])
  })

  it('keeps unsent work in order until it is let go, apart for each person', async () => {
    const local = store()
    const alice = await local.open('person:alice')
    const bob = await local.open('person:bob')
    const first = await alice.addUnsent({ namespace: 'news', id: 'm-1', kind: 'update', layer: 'content', update: state('a') })
    await alice.addUnsent({
      namespace: 'news', id: 'm-1', kind: 'record', record: { kind: 'memo.checked', data: {}, id: 'r-1' }
    })
    expect((await alice.read('news', 'm-1')).unsent.map((row) => row.kind)).toEqual(['update', 'record'])
    expect((await bob.read('news', 'm-1')).unsent).toEqual([])
    await alice.dropUnsent([first])
    expect((await alice.read('news', 'm-1')).unsent.map((row) => row.kind)).toEqual(['record'])
    await alice.letGoOf('news', 'm-1')
    expect(await alice.read('news', 'm-1')).toEqual({ unsent: [] })
  })

  it('lets go of unused copies and beyond the budget, never one with unsent work', async () => {
    const local = store()
    const alice = await local.open('person:alice')
    for (const id of ['old', 'busy', 'new']) {
      await alice.keep('news', id, copy({ content: state(id) }))
    }
    await alice.addUnsent({ namespace: 'news', id: 'busy', kind: 'update', layer: 'content', update: state('x') })
    await alice.evict({ budget: 0, unusedFor: 0, now: Date.now() + 1 })
    expect((await alice.read('news', 'old')).copy).toBeUndefined()
    expect((await alice.read('news', 'new')).copy).toBeUndefined()
    expect((await alice.read('news', 'busy')).copy).toBeDefined()
  })

  it('keeps what was handed back until the app lets it go, and forgets everything on sign-out', async () => {
    const local = store()
    const alice = await local.open('person:alice')
    await alice.handBack({
      namespace: 'news', id: 'm-1', type: 'example/memo', why: 'deleted', at: 1,
      written: [{ path: ['body'], text: 'Mine' }], updates: []
    })
    const [work] = await alice.handedBack()
    expect(work).toMatchObject({ why: 'deleted', written: [{ path: ['body'], text: 'Mine' }] })
    await alice.letGo(work.key)
    expect(await alice.handedBack()).toEqual([])
    await alice.keep('news', 'm-1', copy({ content: state('a') }))
    await alice.forget()
    const again = await local.open('person:alice')
    expect((await again.read('news', 'm-1')).copy).toBeUndefined()
  })
})

describe('what the review found', () => {
  it('never lets go of a copy holding work not yet stored, rows or none', async () => {
    const alice = await store().open('person:alice')
    const writers = [{ client: 7, from: 0 }]
    await alice.keep('news', 'busy', { ...copy({ content: state('mine') }), writers })
    await alice.evict({ budget: 0, unusedFor: 0, now: Date.now() + 1 })
    expect((await alice.read('news', 'busy')).copy).toBeDefined()
  })

  it('lets another tab sign the person out while this one has the store open', async () => {
    const local = store()
    const here = await local.open('person:alice')
    const there = await local.open('person:alice')
    await here.keep('news', 'm-1', copy({ content: state('a') }))
    const forgotten = there.forget()
    const blocked = new Promise((resolve) => setTimeout(() => resolve('blocked'), 1000))
    await expect(Promise.race([forgotten.then(() => 'done'), blocked])).resolves.toBe('done')
  })
})

describe('what a person wrote', () => {
  it('reads in the order the document has it, a line for each block', () => {
    const doc = new Y.Doc()
    const root = doc.get('content')
    const body = new Y.Node('text')
    root.setAttr('body', body)
    const before = Y.encodeStateVector(doc)
    const first = new Y.Node('block')
    const second = new Y.Node('block')
    body.insert(0, [first, second])
    first.insert(0, 'world')
    first.insert(0, 'hello ')
    second.insert(0, 'Second')
    const mine = Y.createContentIdsFromUpdate(Y.encodeStateAsUpdate(doc, before)).inserts
    expect(writtenIn(root, mine)).toEqual([{ path: ['body'], text: 'hello world\nSecond' }])
  })

  it('is their own text and values, by field, without what was around it', () => {
    const doc = new Y.Doc()
    const root = doc.get('content')
    const body = new Y.Node('text')
    const meta = new Y.Node('object')
    root.setAttr('body', body)
    root.setAttr('meta', meta)
    const block = new Y.Node('block')
    body.insert(0, [block])
    block.insert(0, 'Someone else wrote this. ')
    const before = Y.encodeStateVector(doc)
    // Hers, under another client id
    const hers = new Y.Doc()
    Y.applyUpdate(hers, Y.encodeStateAsUpdate(doc))
    const her = hers.get('content')
    const herBlock = (her.getAttr('body') as Y.Node).get(0) as Y.Node
    herBlock.insert(herBlock.length, 'Mine, late.')
    ;(her.getAttr('meta') as Y.Node).setAttr('slug', 'winter')
    const update = Y.encodeStateAsUpdate(hers, before)
    Y.applyUpdate(doc, update)
    const mine = Y.createContentIdsFromUpdate(update).inserts
    expect(writtenIn(root, mine)).toEqual([
      { path: ['body'], text: 'Mine, late.' },
      { path: ['meta', 'slug'], value: 'winter' }
    ])
  })
})
