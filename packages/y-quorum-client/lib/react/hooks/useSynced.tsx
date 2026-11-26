import { useEffect, useState } from 'react'
import type { DocumentHandle } from '../../clientTypes'

/** Whether a document is in step with the server, kept current */
export const useSynced = (handle: DocumentHandle | undefined): boolean => {
  const [synced, setSynced] = useState(handle?.synced ?? false)
  useEffect(() => {
    setSynced(handle?.synced ?? false)
    return handle?.on('synced', setSynced)
  }, [handle])
  return synced
}
