// Following a namespace's presence sees everyone in it, whichever node holds
// their documents; each node filters for the follower as it does for its own
import { afterEach, describe, expect, it } from 'vitest'
import { createClient, type Client } from '@dotvoid/y-quorum-client'
import type { PresenceEntry } from '@dotvoid/y-quorum-client/protocol'
import { defineType, object, text } from '@dotvoid/y-quorum-client/model'
import { memory, type ServerType } from '../lib'
import { Fleet, person } from './_fleet'

const article: ServerType = defineType('example/article', { content: object({ body: text() }) })
const fleets: Fleet[] = []
const clients: Client[] = []

afterEach(async () => {
  clients.splice(0).forEach((client) => client.close())
  await Promise.all(fleets.splice(0).map((fleet) => fleet.close()))
})

const until = async (check: () => boolean, timeout = 6000) => {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeout) {
      throw new Error('Timed out')
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

describe('presence across nodes', () => {
  it('shows a follower who has documents open on other nodes, and only what it may read', async () => {
    const fleet = new Fleet(memory(), {
      types: [article],
      authenticate: (token) => ({ principal: person(token), namespaces: '*' }),
      // Bob may not see the secret one
      authorize: ({ principal, id }) => (principal.id === 'bob' && id === 'secret' ? null : ['editor']),
      leaseTtl: 300
    })
    fleets.push(fleet)
    const a = await fleet.start('a')
    const b = await fleet.start('b')
    await a.server.create('team', 'open', 'example/article', {})
    await a.server.create('team', 'secret', 'example/article', {})

    // Alice works on a, which holds both documents
    const alice = createClient({ url: a.url, token: 'alice', grace: 20 })
    clients.push(alice)
    await alice.open('team', 'open')
    await alice.open('team', 'secret')

    // Bob follows the namespace from b
    const bob = createClient({ url: b.url, token: 'bob', grace: 20 })
    clients.push(bob)
    let seen: PresenceEntry[] = []
    bob.presence('team', (entries) => {
      seen = entries
    })
    await until(() => seen.some((entry) => entry.id === 'open'))
    expect(seen.map((entry) => [entry.principal.id, entry.id])).toEqual([['alice', 'open']])
  }, 15_000)
})
