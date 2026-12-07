import { Element, Node, Path, Range, type Descendant, type Editor } from 'slate'
import type { PluginRegistryComponent } from '../contexts/PluginRegistry/lib/types'
import type {
  ChildElementSpec,
  CopyFunction,
  ElementSpec,
  PluginDefinition
} from '../types/definition'
import {
  TEXTBIT_TYPES_FORMAT,
  clipboardFragment,
  convertUnregistered,
  decodeTextbitTypes,
  fragmentText
} from '../utils/clipboard'
import { withoutEditorUi } from '../utils/clipboardText'
import { newIdFor } from '../editor/newId'
import { TextbitPlugin } from '../utils/textbit-plugin'

/** The source editor's types for the paste in progress; null outside a paste */
const PASTE_SOURCE_TYPES = new WeakMap<Editor, Set<string> | null>()

/**
 * Copy and paste between editors that register different plugins.
 *
 * Copy, cut and drag write the fragment from `clipboardFragment`, and the
 * types this editor renders. Paste turns elements this editor cannot render
 * into text when the copying editor could render them, and leaves elements
 * that were already unknown there as they are. See utils/clipboard.ts.
 *
 * A plugin with a `copy` hook may make the fragment instead, when the
 * selection is inside its element.
 */
export function withClipboard(
  editor: Editor,
  components: Map<string, PluginRegistryComponent>,
  plugins: PluginDefinition[]
) {
  const { setFragmentData, insertData, insertFragment } = editor
  const copiers = copyFunctions(plugins)

  editor.setFragmentData = (data, originEvent) => {
    const own = pluginFragment(editor, copiers)
    const fragment = own ?? clipboardFragment(editor)

    // Slate writes the fragment it gets from getFragment twice: as its own
    // clipboard format and inside the HTML. Hand it ours for both, and keep
    // the HTML and plain text Slate writes, unless a plugin made the fragment.
    const { getFragment } = editor
    editor.getFragment = () => fragment
    try {
      setFragmentData(own ? withFragmentText(data, own) : withoutUi(data), originEvent)
    } finally {
      editor.getFragment = getFragment
    }

    if (data.getData('application/x-slate-fragment')) {
      data.setData(TEXTBIT_TYPES_FORMAT, JSON.stringify([...components.keys()]))
    }
  }

  editor.insertData = (data) => {
    PASTE_SOURCE_TYPES.set(editor, decodeTextbitTypes(data))
    try {
      insertData(data)
    } finally {
      PASTE_SOURCE_TYPES.delete(editor)
    }
  }

  editor.insertFragment = (fragment, options) => {
    const sourceTypes = PASTE_SOURCE_TYPES.get(editor) ?? null
    const nodes = convertUnregistered(
      fragment as Descendant[], new Set(components.keys()), sourceTypes, () => newIdFor(editor)
    )
    if (nodes.length) {
      insertFragment(nodes, options)
    }
  }

  return editor
}

/** The copy hook of each element type whose plugin has one, children included */
function copyFunctions(plugins: PluginDefinition[]): Map<string, CopyFunction> {
  const copiers = new Map<string, CopyFunction>()

  const add = (type: string, spec: ChildElementSpec | ElementSpec, copy: CopyFunction) => {
    copiers.set(type, copy)
    spec.children?.forEach((child) => add(`${type}/${child.type}`, child, copy))
  }

  for (const plugin of plugins) {
    if (TextbitPlugin.isElementPlugin(plugin) && plugin.copy && plugin.element) {
      add(plugin.element.type || plugin.name, plugin.element, plugin.copy)
    }
  }
  return copiers
}

/**
 * The fragment a plugin makes of the selection, if any. Asked of the
 * innermost element holding the whole selection whose plugin has a copy hook.
 */
function pluginFragment(
  editor: Editor,
  copiers: Map<string, CopyFunction>
): Descendant[] | undefined {
  const { selection } = editor
  if (!copiers.size || !selection || Range.isCollapsed(selection)) {
    return undefined
  }

  const [start, end] = Range.edges(selection)
  const common = Path.common(start.path, end.path)
  for (const [node] of Node.levels(editor, common, { reverse: true })) {
    const copy = Element.isElement(node) ? copiers.get(node.type) : undefined
    if (copy) {
      return copy(editor, selection)
    }
  }
  return undefined
}

/**
 * The clipboard as Slate writes it, with HTML and plain text made from a
 * fragment a plugin made, rather than from what is on screen. Slate writes
 * its encoded fragment first, then the HTML, then the plain text.
 */
function withFragmentText(data: DataTransfer, fragment: Descendant[]): DataTransfer {
  let encoded: string | undefined
  return new Proxy(data, {
    get(target, property) {
      if (property === 'setData') {
        return (format: string, value: string) => {
          if (format === 'text/html') {
            return target.setData(format, fragmentText(fragment, encoded).html)
          }
          if (format === 'text/plain') {
            return target.setData(format, fragmentText(fragment, encoded).text)
          }
          if (format.endsWith('fragment')) {
            encoded = value
          }
          return target.setData(format, value)
        }
      }
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    }
  })
}

/**
 * The clipboard as Slate writes it, with the editor's own UI taken out of its
 * HTML and plain text. Slate writes the HTML first.
 */
function withoutUi(data: DataTransfer): DataTransfer {
  let text: string | undefined
  return new Proxy(data, {
    get(target, property) {
      if (property === 'setData') {
        return (format: string, value: string) => {
          if (format === 'text/html') {
            const clean = withoutEditorUi(value)
            text = clean?.text
            return target.setData(format, clean?.html ?? value)
          }
          return target.setData(format, format === 'text/plain' && text !== undefined ? text : value)
        }
      }
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    }
  })
}
