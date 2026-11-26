import { useContext } from 'react'
import type { Client } from '../../clientTypes'
import { QuorumContext } from '../QuorumProvider'

/** The client a `QuorumProvider` above gives */
export const useClient = (): Client => {
  const client = useContext(QuorumContext)
  if (!client) {
    throw new Error('y-quorum: useClient needs a QuorumProvider above it')
  }
  return client
}
