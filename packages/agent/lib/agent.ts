import { Editor, Element, Node, Text, type Path } from 'slate'
import { createContext, type AgentContext, type AgentOptions } from './context'
import { formatElements } from './format'
import { describeWith } from './describe'
import { planEdit, runEdit, isStepError, pathOf, type EditOperation, type EditResult } from './edit'
import { changedSince, recordRevision, revisionOf } from './revisions'
import { asAgent, startRun, type AgentRun, type RunRecorder, setAgentOrigin } from './runs'
import type { AgentPresence } from './presence'
import { textChanges, textsById } from './changes'

/** What `read` takes */
export interface ReadInput {
  /** Start at this top-level element, by handle. Default: the first. */
  from?: string
  /** Top-level elements to return at most. Default: all that fit in `pageSize`. */
  limit?: number
}

/** What `read` gives */
export interface ReadResult {
  /** The document's revision now, to pass to `edit` */
  revision: string
  /** The elements, in the document's line format */
  view: string
  /** Top-level elements in the document */
  total: number
  /** Where the next page starts, when there is more */
  next?: string
  /** The `from` given is no element now: nothing is in view */
  fromNotFound?: true
}

/** What `search` takes */
export interface SearchInput {
  /** Text to look for, case ignored */
  query: string
  /** Matches to return at most. Default: 20. */
  limit?: number
}

/** What `search` gives */
export interface SearchResult {
  /** The document's revision now, to pass to `edit` */
  revision: string
  /** Each text element containing the query, in document order */
  matches: {
    /** The element, as its line in the document's format */
    line: string
    /** The handle of the top-level element it is in, when it is not one itself */
    in?: string
  }[]
}

/** What `edit` takes */
export interface EditInput {
  /** The changes, made in order and all or none */
  operations: EditOperation[]
  /** The revision the changes were planned against, from read or search */
  revision?: string
  /** An id for this batch: sent again, it is not applied again */
  opId?: string
}

/**
 * An agent's access to one document, from `createDocumentAgent`: read it, search
 * it, describe its element types and change it. `createAgentTools` turns it
 * into tools for a model.
 */
export interface DocumentAgent {
  /** The document, or a page of it, in the line format, with handles to name elements by */
  read(input?: ReadInput): ReadResult
  /** The text elements containing some text */
  search(input: SearchInput): SearchResult
  /** The document's element types, marks and inline elements, for a model */
  describe(): string
  /**
   * Make a batch of changes, or suggest them with `review: 'suggest'`. With a
   * `revision`, it fails as `stale` if someone changed what it touches since.
   * Nothing changes when any operation fails.
   */
  edit(input: EditInput): EditResult
  /**
   * Start a run: the edits of one task, undone together if need be. Presence,
   * when given, shows the agent thinking until the run finishes.
   */
  startRun(): AgentRun
  /** @internal What the agent's parts share */
  readonly context: AgentContext
}

const DONE = new WeakMap<Editor, Map<string, EditResult>>()

/** How many finished runs an agent keeps undoable */
const KEPT_RUNS = 20

// The path handles, `@2.1`, an edit names its elements by
function pathHandles(operations: EditOperation[]): string[] {
  return operations.flatMap((operation) => {
    const named = operation as Partial<Record<'id' | 'after' | 'before' | 'into', unknown>>
    return [named.id, named.after, named.before, named.into]
      .filter((handle): handle is string => typeof handle === 'string')
      .map((handle) => handle.trim().replace(/^#/, ''))
      .filter((handle) => handle.startsWith('@'))
  })
}

/**
 * An agent's access to one editor's document: a live editor in the browser,
 * or a headless one from `createTextbitEditor`, shared through Y.js or not.
 * Give it the same plugins as the editor.
 */
export function createDocumentAgent(
  content: Editor,
  options: AgentOptions & { presence?: AgentPresence } = {}
): DocumentAgent {
  const context = createContext(options)
  const pageSize = options.pageSize ?? 24000
  if (options.origin) {
    setAgentOrigin(content, options.origin)
    if (options.suggestIn) {
      setAgentOrigin(options.suggestIn, options.origin)
    }
  }
  const { presence } = options
  let recorder: RunRecorder | undefined
  const finished: AgentRun[] = []
  // A run let go or undone takes no place among those kept
  const forget = (run: AgentRun) => {
    const at = finished.indexOf(run)
    if (at >= 0) {
      finished.splice(at, 1)
    }
  }

  // The editor the agent works in: the document's, or while it suggests, the
  // fork's, where its edits are suggestions
  const target = (): Editor => options.review === 'suggest' && options.suggestIn ? options.suggestIn : content

  const view = (editor: Editor, entries: [Element, Path][]) => formatElements(
    { schema: context.schema, names: context.names, handles: context.handles(editor.children) },
    entries
  )

  const topLevel = (editor: Editor): [Element, Path][] => editor.children.flatMap((node, index): [Element, Path][] =>
    Element.isElement(node) ? [[node, [index]]] : [])

  /** The top-level elements the elements with these ids are in */
  const blocksOf = (editor: Editor, ids: string[]): [Element, Path][] => {
    const indexes = new Set<number>()
    for (const id of ids) {
      try {
        indexes.add(pathOf(editor, id)[0])
      } catch {
        // Removed by the edit
      }
    }
    return [...indexes].sort((a, b) => a - b).flatMap((index): [Element, Path][] => {
      const node = editor.children[index]
      return Element.isElement(node) ? [[node, [index]]] : []
    })
  }

  return {
    context,

    read: (input = {}) => {
      const editor = target()
      presence?.set('reading')
      const revision = recordRevision(editor)
      const blocks = topLevel(editor)
      let start = 0
      let fromNotFound = false
      if (input.from) {
        const match = context.handles(editor.children).resolve(input.from)
        start = match.found ? match.path[0] : blocks.length
        fromNotFound = !match.found
      }

      const limit = Math.max(1, input.limit ?? blocks.length)
      const lines: string[] = []
      let size = 0
      let end = start
      for (; end < blocks.length && end - start < limit; end++) {
        const line = view(editor, [blocks[end]])
        if (lines.length && size + line.length > pageSize) {
          break
        }
        lines.push(line)
        size += line.length + 1
      }

      const handles = context.handles(editor.children)
      return {
        revision,
        view: lines.join('\n'),
        total: blocks.length,
        ...(end < blocks.length ? { next: handles.of(blocks[end][0], blocks[end][1]) } : {}),
        ...(fromNotFound ? { fromNotFound: true as const } : {})
      }
    },

    search: ({ query, limit = 20 }) => {
      const editor = target()
      presence?.set('reading')
      const revision = recordRevision(editor)
      const needle = query.toLowerCase()
      const handles = context.handles(editor.children)
      const matches: SearchResult['matches'] = []

      for (const [node, path] of Node.nodes(editor)) {
        if (matches.length >= limit) {
          break
        }
        const holdsText = Element.isElement(node) && !Editor.isInline(editor, node) && node.children.some((child) => Text.isText(child))
        if (holdsText && Node.string(node).toLowerCase().includes(needle)) {
          const top = editor.children[path[0]]
          matches.push({
            line: view(editor, [[node, path]]).trim(),
            ...(path.length > 1 && Element.isElement(top) ? { in: handles.of(top, [path[0]]) } : {})
          })
        }
      }
      return { revision, matches }
    },

    describe: () => describeWith(context.schema, context.names),

    edit: (input) => {
      const editor = target()
      const done = DONE.get(editor) ?? new Map<string, EditResult>()
      DONE.set(editor, done)
      if (input.opId && done.has(input.opId)) {
        return done.get(input.opId)!
      }

      // Failed: the agent is back to what it was doing, not left reading
      const fail = (error: EditResult & { ok: false }): EditResult => {
        presence?.set(recorder ? 'thinking' : 'idle')
        return error
      }
      const current = revisionOf(editor.children)

      if (options.readOnly) {
        return fail({ ok: false, revision: current, error: { code: 'read-only', message: 'This document is read-only' } })
      }
      if (options.review === 'suggest' && !options.suggestIn) {
        return fail({
          ok: false,
          revision: current,
          error: { code: 'not-allowed', message: 'There is no fork of the document to suggest in', hint: 'Give the agent suggestIn, an editor on the fork' }
        })
      }
      if (!Array.isArray(input.operations) || !input.operations.length) {
        return fail({ ok: false, revision: current, error: { code: 'invalid-operation', message: 'operations must list at least one change' } })
      }

      let plan: ReturnType<typeof planEdit>
      try {
        plan = planEdit(context, editor, input.operations)
      } catch (error) {
        if (isStepError(error)) {
          return fail({ ok: false, revision: current, error: error.error })
        }
        throw error
      }

      // Changed since the agent read it: only the elements it changes matter
      if (input.revision && input.revision !== current) {
        const targets = plan.steps.flatMap((step) => step.targets)
        // An element named by its path is checked by what is at that path:
        // another element there since is a change too
        const changed = changedSince(editor, input.revision,
          [...targets, ...pathHandles(input.operations)])
        if (changed === null || changed.length) {
          const ids = changed?.filter((id) => !id.startsWith('@')) ?? []
          const stale = ids.length ? ids : targets
          return fail({
            ok: false,
            revision: recordRevision(editor),
            error: {
              code: 'stale',
              message: changed === null
                ? 'The document changed since that revision'
                : 'Elements this changes were changed by someone else',
              hint: 'Plan the changes again from the current content, here in view'
            },
            view: view(editor, blocksOf(editor, stale))
          })
        }
      }

      const before = presence ? textsById(editor) : undefined
      const outcome = runEdit(editor, options.plugins, plan, (change) => asAgent(editor, change, recorder?.record))
      if ('error' in outcome) {
        return fail({ ok: false, revision: current, error: outcome.error })
      }
      recorder?.edited()

      const changed = blocksOf(editor, [...plan.steps.flatMap((step) => step.targets), ...plan.inserted])
      // The edit is done the moment it is made: show what changed, not a
      // block being written in, which would read as "wait"
      if (presence && before) {
        presence.addChanges(textChanges(editor, before, changed.map(([, path]) => path[0])))
        presence.set(recorder ? 'thinking' : 'idle')
      }

      const result: EditResult = {
        ok: true,
        revision: recordRevision(editor),
        view: view(editor, changed)
      }
      if (input.opId) {
        done.set(input.opId, result)
        while (done.size > 100) {
          done.delete(done.keys().next().value!)
        }
      }
      return result
    },

    startRun: () => {
      const editor = target()
      // A new task: what the last one changed is no longer news
      presence?.clearChanges()
      presence?.set('thinking')
      const started = startRun(editor, () => {
        if (recorder === started.recorder) {
          recorder = undefined
        }
        presence?.set('idle')
        // Only the latest runs stay undoable: a long-lived agent keeps no more
        finished.push(run)
        for (const old of finished.splice(0, Math.max(0, finished.length - KEPT_RUNS))) {
          old.release()
        }
      })
      recorder = started.recorder
      const { run } = started
      return {
        get edits() {
          return run.edits
        },
        finish: () => run.finish(),
        release: () => {
          run.release()
          forget(run)
        },
        undo: () => {
          const result = run.undo()
          if (result.ok) {
            presence?.clearChanges()
            forget(run)
          }
          return result
        }
      }
    }
  }
}
