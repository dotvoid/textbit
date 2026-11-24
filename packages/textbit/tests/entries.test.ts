// What the entries export: textbit's own, never Slate's under the same names
import { describe, expect, it } from 'vitest'
import * as main from '../lib/main'
import * as headless from '../lib/headless'

describe('the entries', () => {
  it('leave Slate’s values to slate: one Text, the plugin', () => {
    for (const name of ['Element', 'Editor', 'Range', 'Node', 'Transforms']) {
      expect(name in main).toBe(false)
    }
    expect('Text' in main).toBe(false)
    expect(typeof headless.Text).toBe('function')
  })
})
