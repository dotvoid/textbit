import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import path from 'path'

export default defineConfig({
  plugins: [react()],
  test: {
    globals: false,
    environment: 'jsdom',
    setupFiles: './tests/_vitest.setup.ts',
    css: true,
    // Type tests, checked by tsc and never run
    typecheck: {
      enabled: true,
      include: ['tests/**/*.test-d.ts'],
      tsconfig: './tsconfig.typecheck.json'
    }
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './lib'),
    },
  },
})
