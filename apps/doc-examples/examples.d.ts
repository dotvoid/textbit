// What the examples in the guides take as given. An example is a piece of an app: it uses the
// handle, client or server the guide has opened, and helpers of the app's own, without saying
// where they come from. They are declared here, once, with the types they have in an app.
//
// A name of a package is declared only where examples continue one before them; an example
// that starts somewhere new imports what it uses.
import type { ReactNode } from 'react'
import * as YNamespace from '@y/y'
import type * as ReactNamespace from 'react'
import type * as TextbitNamespace from '@dotvoid/textbit'
import type * as PluginsNamespace from '@dotvoid/textbit-plugins'
import type * as QuorumNamespace from '@dotvoid/y-quorum'
import type * as AgentNamespace from '@dotvoid/textbit-agent'
import type * as HeadlessNamespace from '@dotvoid/textbit/headless'
import type {
  TBActionHandler, TBCommentThread, TBComponent, TBEditor, TBElement, TBOwnElementComponent,
  TBPlugin
} from '@dotvoid/textbit'
import type { AgentPresence, DocumentAgent } from '@dotvoid/textbit-agent'
import type { Awareness } from '@y/protocols/awareness'
import type { FoundDocument } from '@dotvoid/y-quorum/mcp'
import type {
  Actor, Change, QuorumServer, S3Bucket, ServerOptions, ServerType, Storage
} from '@dotvoid/y-quorum'
import type { Client, DocumentHandle, Unreviewed } from '@dotvoid/y-quorum-client'
import type { Descendant, Editor, Range } from 'slate'

/** A component of the app's own */
type AppComponent = (props: Record<string, unknown>) => ReactNode

declare global {
  // Opened earlier in the guide
  const client: Client
  const handle: DocumentHandle
  const server: QuorumServer
  const storage: Storage
  const editor: TBEditor
  const agent: DocumentAgent
  const doc: YNamespace.Doc
  const ydoc: YNamespace.Doc
  const field: YNamespace.Node
  const value: Descendant[]
  const setValue: (value: Descendant[]) => void
  const plugins: TBPlugin[]
  const myPlugins: TBPlugin[]
  const token: string
  const presence: AgentPresence
  const awareness: Awareness
  /** What the agent read last */
  const revision: string
  const fork: YNamespace.Doc
  const renderer: ReturnType<typeof YNamespace.createDiffRenderer>
  const article: ServerType
  const url: string
  const threadId: string
  /** Asked of the app's own server */
  const q: string
  const controller: AbortController
  const initial: Descendant[]
  const paragraph: TBElement
  /** A document as 2.x stored it */
  const stored: Uint8Array
  const loadYjs13States: () => Promise<Array<{ id: string, state: Uint8Array }>>

  // Continued from an example before
  const Textbit: typeof TextbitNamespace.Textbit
  const Bold: typeof PluginsNamespace.Bold
  const Italic: typeof PluginsNamespace.Italic
  const useMemo: typeof ReactNamespace.useMemo
  const useState: typeof ReactNamespace.useState
  const useEffect: typeof ReactNamespace.useEffect
  const useCallback: typeof ReactNamespace.useCallback
  const createServer: typeof QuorumNamespace.createServer
  const memory: typeof QuorumNamespace.memory
  const postgres: typeof QuorumNamespace.postgres
  const createDocumentAgent: typeof AgentNamespace.createDocumentAgent
  const createTextbitEditor: typeof HeadlessNamespace.createTextbitEditor
  export import Y = YNamespace

  // Defined earlier in the server's guide
  const plan: ReturnType<typeof QuorumNamespace.defineType>
  const planType: ServerType
  const options: ServerOptions
  const authenticate: ServerOptions['authenticate']
  const importer: Actor
  const id: string

  // The app's own
  const verifyToken: (token: string) => Promise<{ id: string, name: string, team: string } | null>
  const rolesOf: (person: string, namespace: string, id: string) =>
    ReturnType<NonNullable<ServerOptions['authorize']>>
  const publishCopy: (namespace: string, id: string, json: unknown, label?: string) =>
    Promise<void>
  const blockPublishing: (open: Unreviewed[]) => void
  const bucket: S3Bucket
  const saveToDatabase: (namespace: string, id: string, document: unknown,
    at: { seq: number, incarnation?: string }) => Promise<void>
  /** Without an id: the whole namespace */
  const deleteFromDatabase: (namespace: string, id?: string) => Promise<void>
  const loadCursor: () => Promise<string | undefined>
  const saveCursor: (cursor: string) => Promise<void>
  const index: (change: Change) => Promise<void>
  const deliver: (changes: Change[]) => Promise<void>
  const sleep: (ms: number) => Promise<void>
  const withMyPlugin: <T extends Editor>(editor: T) => T
  const myStorage: {
    put: (file: File) => Promise<{ url: string, width?: number, height?: number }>
  }
  const yourAuth: (authorization: string | null) => Promise<{
    userId: string, clientId: string, clientName: string, quorumToken: string
  } | null>
  const yourIndex: { search: (caller: unknown, text?: string) => Promise<FoundDocument[]> }
  /** A web framework that serves web Requests */
  const app: { all: (path: string, serve: (request: Request) => Promise<Response>) => void }
  const fetchToken: () => Promise<string>
  const setReadOnly: (readOnly: boolean) => void
  const showOffline: (offline: boolean) => void
  const showRow: (id: string, value: unknown) => void
  const showWhoIsHere: (entries: unknown[]) => void
  const showLog: (records: unknown[]) => void
  const showSpinner: () => void
  const showUnsavedWork: (work: unknown) => Promise<void>
  const tell: (...what: unknown[]) => void
  const show: (...what: unknown[]) => void
  const keepForLater: (...what: unknown[]) => void
  const user: { id: string, name: string, color: string }
  const saved: { comments: TBCommentThread[] }
  const save: (what: Record<string, unknown>) => void
  /** Ranges a review of the app's own found */
  const findings: Array<{ id: string, range: Range }>
  const MyFactbox: () => TBPlugin

  // The parts of a plugin of the app's own
  const insertFigure: TBActionHandler
  const FigureComponent: TBComponent
  const Caption: TBOwnElementComponent
  const FigureIcon: AppComponent

  // The app's own components
  const Spinner: AppComponent
  const Gone: AppComponent
  const Editor: AppComponent
  const CommentsPanel: AppComponent
  const GutterMenu: AppComponent
  const SelectionToolbar: AppComponent
}
