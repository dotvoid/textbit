import { createServer } from 'node:net'

// From `from`, the first port nothing listens on, at any address. Vite checks
// one address only, and on macOS that succeeds beside a server listening on
// all of them, which then answers localhost in its place.
export async function freePort(from: number): Promise<number> {
  for (let port = from; port < from + 100; port++) {
    // One at a time: `::` takes IPv4 too, and would collide with its neighbours
    let open = true
    for (const host of ['127.0.0.1', '0.0.0.0', '::1', '::']) {
      open &&= await free(port, host)
    }
    if (open) {
      return port
    }
  }
  throw new Error(`No free port from ${from}`)
}

// Whether a port can be listened on at one address. An address the machine
// lacks, such as IPv6 turned off, counts as free.
function free(port: number, host: string): Promise<boolean> {
  return new Promise((done) => {
    const probe = createServer()
    probe.once('error', (error: NodeJS.ErrnoException) => done(error.code !== 'EADDRINUSE'))
    probe.listen(port, host, () => probe.close(() => done(true)))
  })
}
