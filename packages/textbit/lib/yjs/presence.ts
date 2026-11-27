// A field of one's presence in a shared document. A presence starts as none,
// so a document open only to be listed or read shows nobody there: the first
// field set makes it, and clearing a field of none leaves none.

/** What a presence field needs of a Y.js awareness: its local state */
export interface PresenceTarget {
  /** The local state, or `null` when there is none */
  getLocalState(): Record<string, unknown> | null
  /** Replaces the local state; `null` takes this peer out of the presence */
  setLocalState(state: Record<string, unknown> | null): void
}

/**
 * Sets one field of the local presence, making the presence when there is
 * none. Clearing a field (`null` or `undefined`) of no presence does nothing.
 */
export function setPresenceField(awareness: PresenceTarget, field: string, value: unknown): void {
  const state = awareness.getLocalState()
  if (state === null && (value === null || value === undefined)) {
    return
  }
  awareness.setLocalState({ ...(state ?? {}), [field]: value })
}
