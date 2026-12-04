import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    globals: false,
    environment: 'node',
    // Postgres in memory (PGlite) starts slowly when every workspace tests at once
    testTimeout: 30_000
  },
  resolve: {
    // Test against the editor's source, so nothing has to be built first
    alias: [
      { find: /^@dotvoid\/textbit\/headless$/, replacement: resolve(__dirname, '../textbit/lib/headless.ts') },
      {
        find: /^@dotvoid\/textbit-plugins\/definitions$/,
        replacement: resolve(__dirname, '../plugins/lib/definitions.ts')
      },
      { find: /^@dotvoid\/y-quorum-client\/react$/, replacement: resolve(__dirname, '../y-quorum-client/lib/react/index.tsx') },
      { find: /^@dotvoid\/y-quorum-client\/(protocol|model)$/, replacement: resolve(__dirname, '../y-quorum-client/lib/$1.ts') },
      { find: /^@dotvoid\/y-quorum-client$/, replacement: resolve(__dirname, '../y-quorum-client/lib/index.ts') },
      { find: /^@dotvoid\/textbit-agent$/, replacement: resolve(__dirname, '../agent/lib/index.ts') }
    ]
  }
})
