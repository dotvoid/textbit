// What the main entry loads: the client and Y.js, never textbit or Slate
import { describe, expect, it, vi } from 'vitest'

vi.mock('@dotvoid/textbit/headless', () => {
  throw new Error('textbit was loaded')
})

describe('the main entry', () => {
  it('is the client alone; the model, which reads text fields, is its own entry', async () => {
    await expect(import('../lib')).resolves.toHaveProperty('createClient')
    await expect(import('../lib/model')).rejects.toThrow()
  })
})
