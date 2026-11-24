// What each entry loads: the main one never Node's experimental SQLite, which
// warns as it loads
import { describe, expect, it, vi } from 'vitest'

vi.mock('node:sqlite', () => {
  throw new Error('node:sqlite was loaded')
})

describe('the main entry', () => {
  it('does not load node:sqlite; the sqlite entry does', async () => {
    await expect(import('../lib')).resolves.toHaveProperty('createServer')
    await expect(import('../lib/sqlite')).rejects.toThrow()
  })
})
