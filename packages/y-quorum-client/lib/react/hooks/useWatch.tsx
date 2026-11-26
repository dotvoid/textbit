import { useEffect, useState } from 'react'
import { useClient } from './useClient'

/**
 * Some fields of a document, watched without opening it, kept current: for a
 * list of documents. Keyed by path, as `client.watch` gives them.
 */
export const useWatch = (
  namespace: string, id: string | undefined, paths: Array<string | string[]>
): Record<string, unknown> | undefined => {
  const client = useClient()
  const [value, setValue] = useState<Record<string, unknown>>()
  const key = JSON.stringify(paths)
  useEffect(() => {
    if (id === undefined) {
      return
    }
    let gone = false
    let release: (() => void) | undefined
    let stop: (() => void) | undefined
    client.watch(namespace, id, JSON.parse(key) as Array<string | string[]>).then((watch) => {
      if (gone) {
        watch.release()
        return
      }
      setValue(watch.value)
      stop = watch.on('change', setValue)
      release = () => watch.release()
    }, () => {
      if (!gone) {
        setValue(undefined)
      }
    })
    return () => {
      gone = true
      stop?.()
      release?.()
    }
  }, [client, namespace, id, key])
  return value
}
