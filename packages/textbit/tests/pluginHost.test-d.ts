// A host's own data on a plugin, typed by augmenting TBPluginHost in
// ./_pluginHost. Checked by tsc through vitest's typecheck, never run.
import { describe, expectTypeOf, it } from 'vitest'
import type { TBPlugin, TBPluginHost } from '../lib/main'
import type { TBPluginDefinition } from '../lib/headless'
import { codec, type Codec } from './_pluginHost'

describe('TBPluginHost', () => {
  it('types host on a plugin and on a definition', () => {
    expectTypeOf<TBPluginHost>().toEqualTypeOf<{ codec: Codec }>()
    expectTypeOf<NonNullable<TBPlugin['host']>>().toEqualTypeOf<TBPluginHost>()
    expectTypeOf<NonNullable<TBPluginDefinition['host']>>().toEqualTypeOf<TBPluginHost>()

    const plugin: TBPlugin = {
      class: 'leaf',
      name: 'acme/bold',
      getStyle: () => 'b',
      host: { codec }
    }
    expectTypeOf(plugin.host?.codec).toEqualTypeOf<Codec | undefined>()
  })

  it('rejects a wrong value', () => {
    const definition: TBPluginDefinition = {
      class: 'block',
      name: 'acme/box',
      // @ts-expect-error a codec must encode
      host: { codec: { decode: (value: string) => value } }
    }
    void definition

    // @ts-expect-error a field the host did not declare
    const other: TBPluginHost = { codec, extra: true }
    void other
  })
})
