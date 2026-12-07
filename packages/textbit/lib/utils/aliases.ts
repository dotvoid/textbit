import type { ChildElementSpec, PluginDefinition } from '../types/definition'
import { TextbitPlugin } from './textbit-plugin'

/**
 * The older types of the plugins' elements, each with the type of now. A
 * child's older type is under its parent's older type: with `old` an alias
 * of `base/box`, `old/body` is now `base/box/body`.
 */
export function aliasedTypes(plugins: PluginDefinition[]): Map<string, string> {
  const types = new Map<string, string>()
  for (const plugin of plugins) {
    if (!TextbitPlugin.isElementPlugin(plugin) || !plugin.element?.aliases) {
      continue
    }
    const type = plugin.element.type || plugin.name
    for (const alias of plugin.element.aliases) {
      types.set(alias, type)
      addChildren(types, alias, type, plugin.element.children ?? [])
    }
  }
  return types
}

function addChildren(
  types: Map<string, string>,
  alias: string,
  type: string,
  children: ChildElementSpec[]
) {
  for (const child of children) {
    types.set(`${alias}/${child.type}`, `${type}/${child.type}`)
    addChildren(types, `${alias}/${child.type}`, `${type}/${child.type}`, child.children ?? [])
  }
}
