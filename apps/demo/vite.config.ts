import { resolve } from 'node:path'
import { createServer } from 'node:net'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Run against the packages' source, so a change shows without building them.
// A real host imports the published packages instead.
export default defineConfig(async ({ command }) => ({
  // From 5173, the first port nothing listens on, at any address. Vite checks
  // one address only, and on macOS that succeeds beside a server listening on
  // all of them, which then answers localhost in its place.
  ...(command === 'serve' ? { server: { port: await freePort(5173), strictPort: true } } : {}),
  plugins: [react()],
  resolve: {
    // Exact matches, so each package's second entry resolves to its own source
    alias: [
      { find: /^@dotvoid\/textbit-plugins$/, replacement: resolve(__dirname, '../../packages/plugins/lib/index.ts') },
      { find: /^@dotvoid\/textbit-plugins\/definitions$/, replacement: resolve(__dirname, '../../packages/plugins/lib/definitions.ts') },
      { find: /^@dotvoid\/textbit$/, replacement: resolve(__dirname, '../../packages/textbit/lib/main.ts') },
      { find: /^@dotvoid\/textbit\/headless$/, replacement: resolve(__dirname, '../../packages/textbit/lib/headless.ts') },
      { find: /^@dotvoid\/y-quorum-client$/, replacement: resolve(__dirname, '../../packages/y-quorum-client/lib/index.ts') }
    ],
    dedupe: ['react', 'react-dom', 'slate', 'slate-react', '@y/y', '@y/protocols']
  }
}))

async function freePort(from: number): Promise<number> {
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
