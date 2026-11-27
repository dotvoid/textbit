import { useEffect, useState } from 'react'
import type { DocumentHandle, OpenOptions, Refusal } from '../../clientTypes'
import { useClient } from './useClient'

/** A document as a component has it */
export interface DocumentState {
  /** Once open; from a copy on the device too, with `local` */
  handle: DocumentHandle | undefined
  /** Being opened, open, or closed: `refusal` then says why */
  status: 'opening' | 'open' | 'closed'
  /** Why it closed, or could not be opened */
  refusal?: Refusal
  /**
   * Changes when the content or the suggestions are rebuilt, another Y.Doc
   * taking the old one's place: key what binds to them by it, so it binds again
   */
  generation: number
}

/**
 * Opens a document for as long as the component shows it, and lets go of it
 * when the component goes or `id` changes. Nothing is opened without an id.
 * `create` makes it first when there is none.
 */
export const useDocument = (
  namespace: string, id: string | undefined, { create }: Pick<OpenOptions, 'create'> = {}
): DocumentState => {
  const client = useClient()
  const [state, setState] = useState<DocumentState>({ handle: undefined, status: 'opening', generation: 0 })
  // What is made is part of what is opened, by value: a new object each render is the same
  const making = create ? JSON.stringify(create) : undefined
  useEffect(() => {
    if (id === undefined) {
      return
    }
    let handle: DocumentHandle | undefined
    let gone = false
    const stops: Array<() => void> = []
    setState({ handle: undefined, status: 'opening', generation: 0 })
    const options = making ? { create: JSON.parse(making) as OpenOptions['create'] } : {}
    client.open(namespace, id, options).then((opened) => {
      if (gone) {
        opened.release()
        return
      }
      handle = opened
      stops.push(opened.on('rebuilt', ({ layer }) => {
        // Comments follow by themselves; the content and the fork are new Y.Docs
        if (layer !== 'comments') {
          setState((now) => ({ ...now, generation: now.generation + 1 }))
        }
      }))
      stops.push(opened.on('closed', (refusal) => setState((now) => ({ ...now, status: 'closed', refusal }))))
      setState({ handle: opened, status: 'open', generation: 0 })
    }, (error: unknown) => {
      if (!gone) {
        const code = (error as { code?: Refusal['code'] }).code ?? 'unavailable'
        const reason = error instanceof Error ? error.message : String(error)
        setState({ handle: undefined, status: 'closed', refusal: { code, reason }, generation: 0 })
      }
    })
    return () => {
      gone = true
      stops.forEach((stop) => stop())
      handle?.release()
    }
  }, [client, namespace, id, making])
  return state
}
