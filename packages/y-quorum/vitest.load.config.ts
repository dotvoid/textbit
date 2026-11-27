import { mergeConfig } from 'vitest/config'
import base from './vitest.config'

// The load runs: slow, measured, never part of `npm test`
export default mergeConfig(base, {
  test: { include: ['load/**/*.ts'], testTimeout: 30 * 60_000 }
})
