import { Command } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { pageCode, pagePart } from '@notrecode/web-plugin/page-part'
import { Effect, Schema } from 'effect'
import { KernelClient } from '../kernel-client.ts'
import type { RegionPrefs } from './region-prefs.ts'
import { RegionLayout, ShellMessage, type ShellModel } from './shell-model.ts'

/**
 * The status bar's items as a person arranges them (owner round 35, r35-img7): each item is declared data
 * (`statusbar.items` slot items), and what a person did to them is `web.regions['statusbar.items']`, the setting every
 * region already reads: dragging one onto another moves it before it (`page.status.move`), and the items popover at the
 * bar's end lists every item with an eye to take it off the bar or add it back (`page.status.hide`), an item offered
 * hidden (`SlotItem.hiddenByDefault`, a host reading) included. Borrowed from VS Code's status bar menu (one row per
 * item) and from this page's own Organize rail popover.
 */

/** The HTML drag data type a status item carries: its id. */
const statusDrag = 'application/x-notrecode-status-item'

/** The status bar's slot, as plugins fill it. */
const statusSlot = 'statusbar.items'

/** One item as the bar and its popover know it. */
interface StatusEntry {
  readonly id: string
  readonly hiddenByDefault?: boolean | undefined
}

/** One item as the popover lists it, with its glyph's mask class and its plugin's identity tone. */
interface StatusItemEntry extends StatusEntry {
  readonly title: string
  readonly icon: string
  readonly plugin: string
}

/** Whether a person's preferences leave the item off the bar. */
const isHidden = (prefs: RegionPrefs | undefined, entry: StatusEntry) =>
  (prefs?.hidden ?? []).includes(entry.id) || (entry.hiddenByDefault === true && !(prefs?.shown ?? []).includes(entry.id))

/**
 * Every item, hidden ones included: the ids `order` names first in that order (an id no item has is ignored), then the
 * rest in the order given. A hidden item keeps its place in the list, so putting it back returns it there.
 */
const listed = <Item extends { readonly id: string }>(items: ReadonlyArray<Item>, prefs: RegionPrefs | undefined): ReadonlyArray<Item> => {
  const order = prefs?.order ?? []
  const first = order.flatMap(id => items.filter(item => item.id === id))
  return [...first, ...items.filter(item => !order.includes(item.id))]
}

/**
 * The preferences once `item` moved before `before` (`''`: to the end), over the whole list (`listed`): the whole order
 * is written, hidden items included, so the move holds whatever the slot's own order does next.
 */
const moved = (input: { readonly prefs: RegionPrefs | undefined; readonly listed: ReadonlyArray<string>; readonly item: string; readonly before: string }) => {
  const rest = input.listed.filter(id => id !== input.item)
  const at = input.before === '' ? -1 : rest.indexOf(input.before)
  const order = at === -1 ? [...rest, input.item] : [...rest.slice(0, at), input.item, ...rest.slice(at)]
  return { ...input.prefs, order }
}

/** The preferences once `entry` was taken off the bar (`hidden`) or put back on it. */
const toggled = (input: { readonly prefs: RegionPrefs | undefined; readonly entry: StatusEntry; readonly hidden: boolean }): RegionPrefs => {
  const id = input.entry.id
  const hiddenIds = (input.prefs?.hidden ?? []).filter(other => other !== id)
  const shownIds = (input.prefs?.shown ?? []).filter(other => other !== id)
  const offered = input.entry.hiddenByDefault === true
  return {
    ...input.prefs,
    hidden: input.hidden && !offered ? [...hiddenIds, id] : hiddenIds,
    shown: !input.hidden && offered ? [...shownIds, id] : shownIds,
  }
}

/**
 * Writes `web.regions` (`config.set`); every open page follows the change back (`shell-subscriptions.ts`). A failure is a
 * toast saying what to do.
 */
class SaveRegionLayout extends Command.Service<SaveRegionLayout>()('shell/SaveRegionLayout', { args: { layout: RegionLayout }, success: ShellMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ layout }) =>
        pageCode(() => import('./save-setting.ts')).pipe(
          Effect.flatMap(({ saveSetting }) =>
            saveSetting({
              client,
              key: 'web.regions',
              value: Schema.encodeSync(RegionLayout)(layout),
              lost: 'The arrangement was not saved',
              next: 'Arrange it again',
            }),
          ),
          Effect.as(ShellMessage.MovedFocus()),
        )
    }),
  )
}

/** ui-kit's Popover loads with the first time a person opens the items popover, not with the page. */
const StatusItemsChild = pagePart('StatusItems', () => import('./status-items-view.ts').then(module => module.StatusItemsView))

/** The items popover, against its button; nothing while it is closed. */
const view = (h: Html.H<ShellMessage>, model: ShellModel, entries: ReadonlyArray<StatusItemEntry>) => {
  const prefs = model.regionLayout[statusSlot]
  return model.statusMenu
    ? StatusItemsChild(h, {
        key: 'status-items',
        props: {
          anchor: 'status-items-menu',
          items: entries.map(entry => ({
            id: entry.id,
            title: entry.title,
            icon: entry.icon,
            plugin: entry.plugin,
            ...(entry.hiddenByDefault === undefined ? {} : { hiddenByDefault: entry.hiddenByDefault }),
          })),
          ...(prefs === undefined ? {} : { prefs }),
        },
        onEmit: event => (event._tag === 'Ran' ? ShellMessage.RanStatusMenu({ command: event.command }) : ShellMessage.ToggledStatusMenu({ open: false })),
      })
    : null
}

/** The status bar's arrangement: its slot, its drag type, the edits and the popover. */
export class StatusItems {
  static readonly slot = statusSlot
  static readonly drag = statusDrag
  static readonly isHidden = isHidden
  static readonly listed = listed
  static readonly moved = moved
  static readonly toggled = toggled
  static readonly save = SaveRegionLayout
  static readonly view = view
}
