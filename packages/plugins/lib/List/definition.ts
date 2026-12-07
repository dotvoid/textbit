import type { TBPluginDefinition } from '@dotvoid/textbit/headless'
import { TextbitEditor, TextbitElement } from '@dotvoid/textbit/headless'
import { Editor, Element, Path, Range, Transforms, type NodeEntry } from 'slate'
import { hotkeyOption } from '../shared/hotkey'

export const UNORDERED = 'base/unordered-list'
export const ORDERED = 'base/ordered-list'
const LIST_TYPES = [UNORDERED, ORDERED]
const ITEM_TYPES = LIST_TYPES.map((type) => `${type}/list-item`)

/** Options of `UnorderedList` and `OrderedList` */
export type ListOptions = {
  /** The action's name in menus and for screen readers, e.g. a translation */
  title?: string
  /** Hint in an empty list item */
  placeholder?: string
  /**
   * Replace the default shortcut, or remove it with `false`. Defaults, as in
   * Google Docs: Ctrl/⌘+Shift+8 for bullets, Ctrl/⌘+Shift+7 for numbers.
   */
  hotkey?: string | false
}

/** A bullet list. Use it with OrderedList to switch a list between the two. */
export const UnorderedList = (options: ListOptions = {}): TBPluginDefinition =>
  listPlugin(UNORDERED, options.title ?? 'Bullet list', hotkeyOption(options.hotkey, 'mod+shift+8'))

/** A numbered list. Use it with UnorderedList to switch a list between the two. */
export const OrderedList = (options: ListOptions = {}): TBPluginDefinition =>
  listPlugin(ORDERED, options.title ?? 'Numbered list', hotkeyOption(options.hotkey, 'mod+shift+7'))

function listPlugin(
  type: string,
  title: string,
  hotkey: string | undefined
): TBPluginDefinition {
  return {
    class: 'text',
    name: type,
    actions: [
      {
        name: 'toggle',
        title,
        hotkey,
        visibility: (element, innerElement) => {
          const target = innerElement ?? element
          return [
            ['base/text', ...LIST_TYPES, ...ITEM_TYPES].includes(target.type),
            true,
            target.type === type || target.type === `${type}/list-item`
          ]
        },
        handler: ({ editor }) => {
          toggleList(editor, type)
        }
      },
      {
        // Enter on the last item: a new item, or out of the list when it is
        // empty. Elsewhere in a list Slate's own Enter already does the right thing.
        name: 'enter',
        hotkey: 'enter',
        when: (editor) => lastItem(editor, type) !== undefined,
        visibility: () => [false, false, false],
        handler: ({ editor, event }) => {
          event?.preventDefault()
          enterOnLastItem(editor, type)
        }
      }
    ],
    element: {
      class: 'text',
      schema: {
        description: type === ORDERED ? 'A numbered list' : 'A bullet list'
      },
      constraints: {
        normalizeNode: (editor: Editor, entry: NodeEntry) => normalizeList(editor, entry, type)
      },
      children: [{
        type: 'list-item',
        class: 'text',
        schema: { description: 'An item in the list' }
      }]
    }
  }
}

/** The list item under a collapsed caret, if it is the last item of a list of this type */
function lastItem(editor: Editor, type: string): { itemPath: Path, listPath: Path, list: Element } | undefined {
  const { selection } = editor
  if (!selection || !Range.isCollapsed(selection)) {
    return undefined
  }

  const [entry] = Editor.nodes(editor, {
    at: selection,
    match: (n) => Element.isElement(n) && n.type === `${type}/list-item`
  })
  if (!entry) {
    return undefined
  }

  const itemPath = entry[1]
  const listPath = Path.parent(itemPath)
  const [list] = Editor.node(editor, listPath)
  if (!Element.isElement(list) || itemPath[itemPath.length - 1] !== list.children.length - 1) {
    return undefined
  }
  return { itemPath, listPath, list }
}

function enterOnLastItem(editor: Editor, type: string): void {
  const found = lastItem(editor, type)
  if (!found) {
    return
  }
  const { itemPath, listPath, list } = found

  if (Editor.string(editor, itemPath) !== '') {
    Transforms.splitNodes(editor, {
      match: (n) => Element.isElement(n) && n.type === `${type}/list-item`,
      always: true
    })
    return
  }

  // An empty last item leaves the list, as a paragraph after it. The only item
  // turns the whole list into that paragraph.
  Editor.withoutNormalizing(editor, () => {
    const at = list.children.length === 1 ? listPath : Path.next(listPath)
    Transforms.removeNodes(editor, { at: list.children.length === 1 ? listPath : itemPath })
    Transforms.insertNodes(editor, {
      id: TextbitEditor.newId(editor),
      class: 'text',
      type: 'base/text',
      children: [{ text: '' }]
    }, { at })
    Transforms.select(editor, Editor.start(editor, at))
  })
}

/**
 * In a list of this type: back to paragraphs. In the other list type: switch the
 * whole list. In paragraphs: make them a list.
 */
function toggleList(editor: Editor, type: string): void {
  const { selection } = editor
  if (!selection) {
    return
  }

  const [listEntry] = Editor.nodes(editor, {
    at: Editor.unhangRange(editor, selection),
    match: (n) => Element.isElement(n) && LIST_TYPES.includes(n.type)
  })

  if (listEntry) {
    const [list, listPath] = listEntry as NodeEntry<Element>
    const itemType = `${list.type}/list-item`
    Editor.withoutNormalizing(editor, () => {
      if (list.type === type) {
        Transforms.setNodes(editor, { type: 'base/text', properties: {} },
          { at: listPath, match: (n) => Element.isElement(n) && n.type === itemType })
        Transforms.unwrapNodes(editor, { at: listPath })
      } else {
        Transforms.setNodes(editor, { type: `${type}/list-item` },
          { at: listPath, match: (n) => Element.isElement(n) && n.type === itemType })
        Transforms.setNodes(editor, { type }, { at: listPath })
      }
    })
    return
  }

  // Only paragraphs become a list: the text parts of a quote or a table stay
  // where they are, whatever the selection spans
  const blocks = [...Editor.nodes(editor, {
    at: Editor.unhangRange(editor, selection),
    match: (_, path) => path.length === 1
  })]
  const paragraphs = blocks.every(([node]) => Element.isElement(node) && node.type === 'base/text')
  if (!blocks.length || !paragraphs) {
    return
  }

  Editor.withoutNormalizing(editor, () => {
    Transforms.setNodes(editor, { type: `${type}/list-item`, properties: {} }, {
      match: (n) => !Editor.isEditor(n) && TextbitElement.isElement(n) && n.class === 'text'
    })
    Transforms.wrapNodes(editor, {
      id: TextbitEditor.newId(editor),
      class: 'text',
      type,
      children: []
    })
  })
}

function normalizeList(editor: Editor, [node, path]: NodeEntry, type: string): boolean | undefined {
  if (!Element.isElement(node)) {
    return undefined
  }

  // Without items: as Slate reads an emptied list, one empty text
  if (!node.children.some((child) => Element.isElement(child))) {
    Transforms.removeNodes(editor, { at: path })
    return true
  }

  for (let i = 0; i < node.children.length; i++) {
    const child = node.children[i]
    if (TextbitElement.isElement(child) && child.type !== `${type}/list-item`) {
      Transforms.setNodes(editor, { type: `${type}/list-item` }, { at: [...path, i] })
      return true
    }
  }
  return undefined
}
