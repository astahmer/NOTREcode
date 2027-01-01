import type { MenuItem, MenuName } from '@notrecode/runtime-contracts/ui'
import type { Schema } from 'effect'

/**
 * The plugins' entries of one context menu (`MenuItem`), as a menu draws them after its own: their templates filled from
 * what the menu is open on, sorted by group, rank and id. The shell names where the entries come from once at boot
 * (`page-registry.ts`), so a plugin's menu (a thread row's, a changed file's) lists them without importing the shell.
 */

/** One entry ready to draw and run: `value` is its menu row's value, `command` the page command it runs with `input`. */
export interface MenuEntry {
  readonly value: string
  readonly label: string
  readonly icon: string | undefined
  readonly group: NonNullable<MenuItem['group']>
  readonly command: string
  readonly input: Readonly<Record<string, Schema.Json>>
}

const groupOrder: ReadonlyArray<MenuEntry['group']> = ['open', 'copy', 'move', 'plugin']

/** The row value of a plugin's entry, which a menu's own values never start with. */
const valuePrefix = 'plugin:'

/** What a menu is open on: words, or a number (a message's seq) that a template naming it alone keeps a number. */
type Facts = Readonly<Record<string, string | number>>

const wholeFact = /^\{([A-Za-z]+)\}$/u

/** `value` with every `{fact}` filled, or undefined when one it names is empty for this menu right now. */
const fill = (value: Schema.Json, facts: Facts): Schema.Json | undefined => {
  if (typeof value === 'string') {
    const whole = facts[wholeFact.exec(value)?.[1] ?? '']
    if (typeof whole === 'number') return whole
    let missing = false
    const filled = value.replace(/\{([A-Za-z]+)\}/gu, (_, name: string) => {
      const fact = String(facts[name] ?? '')
      if (fact === '') missing = true
      return fact
    })
    return missing ? undefined : filled
  }
  if (value === null || typeof value !== 'object') return value
  if (isList(value)) {
    const items = value.map(item => fill(item, facts))
    return items.includes(undefined) ? undefined : items.flatMap(item => (item === undefined ? [] : [item]))
  }
  return filledInput(value, facts)
}

const isList = (value: Schema.JsonArray | Schema.JsonObject): value is Schema.JsonArray => Array.isArray(value)

/** An input with every `{fact}` filled from `facts`, or undefined when one it names is empty: a code block action's too. */
export const filledInput = (
  value: Readonly<Record<string, Schema.Json>>,
  facts: Facts,
): Readonly<Record<string, Schema.Json>> | undefined => {
  const filled: Record<string, Schema.Json> = {}
  for (const [key, item] of Object.entries(value)) {
    const next = fill(item, facts)
    if (next === undefined) return undefined
    filled[key] = next
  }
  return filled
}

/** The entries `items` add to `menu`, open on `facts`: filled, the ones naming an empty fact left out, in menu order. */
export const menuEntries = (options: {
  readonly items: ReadonlyArray<MenuItem>
  readonly menu: MenuName
  readonly facts: Facts
}): ReadonlyArray<MenuEntry> =>
  options.items
    .filter(item => item.menu === options.menu)
    .flatMap(item => {
      const input = filledInput(item.input, options.facts)
      return input === undefined
        ? []
        : [
            {
              value: `${valuePrefix}${item.plugin}/${item.id}`,
              label: item.title,
              icon: item.icon,
              group: item.group ?? 'plugin',
              command: item.command,
              input,
              rank: item.rank ?? 0,
            },
          ]
    })
    .sort((left, right) => groupOrder.indexOf(left.group) - groupOrder.indexOf(right.group) || left.rank - right.rank || left.value.localeCompare(right.value))
    .map(({ rank: _rank, ...entry }) => entry)

let source = (): ReadonlyArray<MenuItem> => []

/** The page's menu entries: the shell names the source once at boot; before that, and outside a page, there are none. */
export const pageMenuItems = {
  entries: (options: { readonly menu: MenuName; readonly facts: Facts }) => menuEntries({ ...options, items: source() }),
  provide: (items: () => ReadonlyArray<MenuItem>): void => {
    source = items
  },
  /** A picked entry as `IslandEvents.RunCommand` names a page command: without its `page.`. */
  runArgs: (entry: MenuEntry) => ({ command: entry.command.replace(/^page\./u, ''), input: entry.input }),
}
