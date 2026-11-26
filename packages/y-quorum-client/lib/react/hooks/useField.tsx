import { useEffect, useState } from 'react'
import type { DocumentHandle } from '../../clientTypes'

/**
 * A plain field of a document's content, by dot path or segments, kept
 * current as anyone changes it: a value as it is, a text field, object, list
 * or set as its Y.js node, for binding. Nothing without a handle, or where
 * nothing is.
 */
export const useField = (handle: DocumentHandle | undefined, path: string | string[]): unknown => {
  const segments = typeof path === 'string' ? path.split('.') : path
  const key = segments.join('\u0000')
  const read = () => (handle ? valueAt(handle, key.split('\u0000')) : undefined)
  const [value, setValue] = useState(read)
  useEffect(() => {
    if (!handle) {
      setValue(undefined)
      return
    }
    const look = () => setValue(() => valueAt(handle, key.split('\u0000')))
    look()
    // The content's Y.Doc, and the new one after a rebuild
    let doc = handle.doc
    doc.on('update', look)
    const stop = handle.on('rebuilt', () => {
      doc.off('update', look)
      doc = handle.doc
      doc.on('update', look)
      look()
    })
    return () => {
      doc.off('update', look)
      stop()
    }
  }, [handle, key])
  return value
}

function valueAt(handle: DocumentHandle, segments: string[]): unknown {
  let value: unknown = handle.content
  for (const segment of segments) {
    if (!value || typeof (value as { getAttr?: unknown }).getAttr !== 'function') {
      return undefined
    }
    value = (value as { getAttr: (key: string) => unknown }).getAttr(segment)
  }
  return value
}
