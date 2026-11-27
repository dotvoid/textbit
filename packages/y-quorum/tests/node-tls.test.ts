// Nodes reaching each other over wss with a certificate authority of their own
import { afterEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import type { Server as HttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineType, object, text } from '@dotvoid/y-quorum-client/model'
import { createServer, memory, type QuorumServer, type ServerType } from '../lib'
import { openRelay } from '../lib/cluster'

const note: ServerType = defineType('example/note', { content: object({ body: text() }) })
const secret = 'shared between the nodes'
const node = { principal: { kind: 'service' as const, id: 'node:a', name: 'Node a' }, namespaces: '*' as const }

// A self-signed certificate for localhost, where openssl is there to make one
function certificate(): { key: string, cert: string } | undefined {
  const folder = mkdtempSync(join(tmpdir(), 'y-quorum-tls-'))
  try {
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
      '-addext', 'subjectAltName=DNS:localhost', '-keyout', join(folder, 'key.pem'), '-out', join(folder, 'cert.pem')
    ], { stdio: 'ignore' })
    return { key: readFileSync(join(folder, 'key.pem'), 'utf8'), cert: readFileSync(join(folder, 'cert.pem'), 'utf8') }
  } catch {
    return undefined
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

const tls = certificate()
let server: QuorumServer | undefined
let https: HttpsServer | undefined

afterEach(async () => {
  await server?.close()
  await new Promise((resolve) => (https ? https.close(resolve) : resolve(undefined)))
})

describe('nodes over wss', () => {
  it.skipIf(!tls)('trust a certificate authority of their own, given as nodeTls', async () => {
    server = createServer({
      types: [note], storage: memory(), authenticate: () => null, nodeSecret: secret,
      node: { id: 'b', address: '' }
    })
    https = createHttpsServer({ key: tls!.key, cert: tls!.cert })
    server.attach(https as unknown as HttpServer)
    await new Promise<void>((resolve) => https!.listen(0, resolve))
    const address = `wss://localhost:${(https.address() as AddressInfo).port}`

    // Without the authority, a self-signed node is not trusted
    await expect(openRelay(address, secret, node, () => undefined, () => undefined, { from: 'a', to: 'b', link: true }))
      .rejects.toBeDefined()
    const relay = await openRelay(address, secret, node, () => undefined, () => undefined,
      { from: 'a', to: 'b', link: true, tls: { ca: tls!.cert } })
    relay.close()
  })
})
