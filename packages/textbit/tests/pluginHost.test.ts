// A host's own data on a plugin reaches the registered plugin as given
import { describe, expect, it } from 'vitest'
import type { TBPlugin } from '../lib/main'
import { createRegistry } from '../lib/contexts/PluginRegistry/lib/createRegistry'
import { createTextbitEditor } from '../lib/editor/createTextbitEditor'
import { pluginsOf } from '../lib/editor/pluginsOf'
import { codec } from './_pluginHost'

const host = { codec }
const Box = (): TBPlugin => ({
  class: 'block',
  name: 'acme/box',
  element: { class: 'block' },
  host
})

describe('a plugin’s host data', () => {
  it('is kept by the registry, the same object', () => {
    const { plugins } = createRegistry([Box()])
    const box = plugins.find((plugin) => plugin.name === 'acme/box')
    expect(box?.host).toBe(host)
    expect(box?.host?.codec).toBe(codec)
  })

  it('is kept by a headless editor', () => {
    const editor = createTextbitEditor({ plugins: [Box()] })
    const box = pluginsOf(editor).find((plugin) => plugin.name === 'acme/box')
    expect(box?.host).toBe(host)
  })
})
