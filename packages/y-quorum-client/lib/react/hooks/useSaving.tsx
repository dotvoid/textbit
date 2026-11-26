import { useEffect, useState } from 'react'
import type { DocumentHandle, Saving } from '../../clientTypes'

/** Where the work written in a document is, kept current: for telling the person */
export const useSaving = (handle: DocumentHandle | undefined): Saving | undefined => {
  const [saving, setSaving] = useState(handle?.saving)
  useEffect(() => {
    setSaving(handle?.saving)
    return handle?.on('saving', setSaving)
  }, [handle])
  return saving
}
