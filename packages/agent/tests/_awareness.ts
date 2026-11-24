import type { AwarenessLike } from '../lib'

/** An awareness that tells each field set, as a Y.js one keeps them: none until the first */
export function fieldAwareness(onField: (field: string, value: unknown) => void): AwarenessLike {
  let local: Record<string, unknown> | null = null
  return {
    getLocalState: () => local,
    setLocalState: (next) => {
      for (const [field, value] of Object.entries(next ?? {})) {
        if (JSON.stringify(value) !== JSON.stringify(local?.[field])) {
          onField(field, value)
        }
      }
      local = next
    }
  }
}
