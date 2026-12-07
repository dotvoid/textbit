// A host's own data on its plugins, added as a host adds it. Hosts augment
// `@dotvoid/textbit`; the tests augment the entry they import.

/** A codec for the host's own format */
export interface Codec {
  encode(value: string): string
}

export const codec: Codec = { encode: (value) => value }

declare module '../lib/main' {
  interface TBPluginHost {
    codec: Codec
  }
}
