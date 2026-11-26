// @vitest-environment jsdom
// The React hooks against a server: a document opened and let go of with its
// component, a field followed as others change it
import { afterEach, describe, expect, it } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import type { AddressInfo } from 'node:net'
import NodeWebSocket from 'ws'
import { createClient, type Client } from '@dotvoid/y-quorum-client'
import { QuorumProvider, useDocument, useField, useSaving, useWatch } from '@dotvoid/y-quorum-client/react'
import type { DocumentHandle } from '@dotvoid/y-quorum-client'
import { defineType, object, oneOf } from '@dotvoid/y-quorum-client/model'
import type { Principal } from '@dotvoid/y-quorum-client/protocol'
import { createServer, memory, type QuorumServer, type ServerType } from '../lib'

const memo: ServerType = defineType('example/memo', { content: object({ status: oneOf(['draft', 'ready']) }) })
const people: Record<string, Principal> = {
  alice: { kind: 'person', id: 'alice', name: 'Alice' },
  bob: { kind: 'person', id: 'bob', name: 'Bob' }
}

let server: QuorumServer
let client: Client

afterEach(async () => {
  await client.close()
  await server.close()
})

const Status = ({ id }: { id: string }) => {
  const { handle, status } = useDocument('news', id)
  const value = useField(handle, 'status')
  const saving = useSaving(handle)
  return <p data-testid='status'>{status}: {String(value)}, {saving ?? 'none'}</p>
}

describe('the React hooks', () => {
  it('open a document with its component, follow a field, and let go of it when it goes', async () => {
    server = createServer({
      types: [memo],
      storage: memory(),
      authenticate: (token) => (people[token] ? { principal: people[token], namespaces: ['news'] } : null),
      authorize: ({ principal }) => (principal.id === 'alice' ? ['editor'] : ['reader']),
      idle: 50
    })
    const url = `ws://127.0.0.1:${((await server.listen(0)).address() as AddressInfo).port}`
    await server.create('news', 'm-1', 'example/memo', { status: 'draft' })
    // Node's WebSocket, not jsdom's: what is tested here is the hooks
    client = createClient({ url, token: 'alice', grace: 10, WebSocket: NodeWebSocket as unknown as typeof WebSocket })
    const shown = render(<QuorumProvider client={client}><Status id='m-1' /></QuorumProvider>)
    await waitFor(() => expect(screen.getByTestId('status').textContent).toBe('open: draft, saved'))

    // Someone else changes it: the component follows
    await act(async () => {
      await server.transact('news', 'm-1', { principal: people.alice }, (content) => content.setAttr('status', 'ready'))
    })
    await waitFor(() => expect(screen.getByTestId('status').textContent).toBe('open: ready, saved'))

    // Gone with the component: released, the server lets go of it in a while
    shown.unmount()
    await waitFor(async () => expect((await server.read('news', 'm-1'))?.json.status).toBe('ready'))
    await waitFor(() => expect(client.hasUnsavedChanges).toBe(false))
  })

  it('give a new generation when a refusal rebuilds the content, and watch fields unopened', async () => {
    server = createServer({
      types: [memo],
      storage: memory(),
      authenticate: (token) => (people[token] ? { principal: people[token], namespaces: ['news'] } : null),
      authorize: ({ principal }) => (principal.id === 'alice' ? ['editor'] : ['reader']),
      idle: 50
    })
    const url = `ws://127.0.0.1:${((await server.listen(0)).address() as AddressInfo).port}`
    await server.create('news', 'm-2', 'example/memo', { status: 'draft' })
    client = createClient({ url, token: 'bob', grace: 10, WebSocket: NodeWebSocket as unknown as typeof WebSocket })
    let opened: DocumentHandle | undefined
    const Reader = () => {
      const { handle, generation } = useDocument('news', 'm-2')
      opened = handle
      const watched = useWatch('news', 'm-2', ['status'])
      return <p data-testid='reader'>{generation}: {String(watched?.status)}</p>
    }
    render(<QuorumProvider client={client}><Reader /></QuorumProvider>)
    await waitFor(() => expect(screen.getByTestId('reader').textContent).toBe('0: draft'))
    // A reader's write is refused: the content is rebuilt, another Y.Doc
    act(() => {
      opened!.content.setAttr('status', 'ready')
    })
    await waitFor(() => expect(screen.getByTestId('reader').textContent).toBe('1: draft'))
    await act(async () => {
      await server.transact('news', 'm-2', { principal: people.alice }, (content) => content.setAttr('status', 'ready'))
    })
    await waitFor(() => expect(screen.getByTestId('reader').textContent).toBe('1: ready'))
  })
})
