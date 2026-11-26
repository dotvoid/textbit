import { createContext, type ReactNode } from 'react'
import type { Client } from '../clientTypes'

export const QuorumContext = createContext<Client | undefined>(undefined)

/** Gives the components below one client: one connection, however many documents */
export const QuorumProvider = ({ client, children }: { client: Client, children: ReactNode }) => (
  <QuorumContext.Provider value={client}>{children}</QuorumContext.Provider>
)
