// What the server's entry offers: the server, its stores, and the type model
// for defining types; the client's own helpers stay in the client
import { describe, expect, it } from 'vitest'
import * as quorum from '../lib'
import * as model from '@dotvoid/y-quorum-client/model'

describe("the server's entry", () => {
  it('has what defining types and reading content needs', () => {
    for (const name of ['createServer', 'defineType', 'text', 'object', 'list', 'oneOf', 'addItem', 'toJSON']) {
      expect(quorum).toHaveProperty(name)
    }
  })

  it("leaves the client's helpers to the client", () => {
    for (const name of ['actorKey', 'resolvePath', 'pathOf', 'writeField', 'isRecord']) {
      expect(model).toHaveProperty(name)
      expect(quorum).not.toHaveProperty(name)
    }
  })
})
