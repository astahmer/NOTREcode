import { Command, Component } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { loadChunk } from '@notrecode/web-plugin/chunk-load'
import { toasts } from '@notrecode/web-plugin/toast'
import { Effect, Schema } from 'effect'
import { describeError } from '../errors.ts'
import { KernelClient } from '../kernel-client.ts'
import { RegionLayout, type RegionPrefs, ShellMessage, type ShellModel } from './shell-model.ts'

/**
 * The status bar's items as a person arranges them (owner round 35, r35-img7): each item is declared data
 * (`statusbar.items` slot items), and what a person did to them is `web.regions['statusbar.items']`, the setting every
 * region already reads: dragging one onto another moves it before it (`page.status.move`), and the items menu at the
 * bar's end lists every item with a check to take it off the bar or add it back (`page.status.hide`), an item offered
 * hidden (`SlotItem.hiddenByDefault`, a host reading) included. Borrowed from VS Code's status bar menu (one checked row
 * per item) and from this page's own rail, whose views drag into a new order.
 */

const configContracts = loadChunk(() => import('@notrecode/config/contracts'))

/** The HTML drag data type a status item carries: its id. */
const statusDrag = 'application/x-notrecode-status-item'

/** The status bar's slot, as plugins fill it. */
const statusSlot = 'statusbar.items'

/** One item as the bar and its menu know it. */
interface StatusEntry {
  readonly id: string
  readonly hiddenByDefault?: boolean | undefined
}

/** Whether a person's preferences leave the item off the bar. */
const isHidden = (prefs: RegionPrefs | undefined, entry: StatusEntry) =>
  (prefs?.hidden ?? []).includes(entry.id) || (entry.hiddenByDefault === true && !(prefs?.shown ?? []).includes(entry.id))

/**
 * The preferences once `item` moved before `before` (`''`: to the end), over the items as drawn now (`drawn`): the whole
 * drawn order is written, so the move holds whatever the slot's own order does next.
 */
const moved = (input: { readonly prefs: RegionPrefs | undefined; readonly drawn: ReadonlyArray<string>; readonly item: string; readonly before: string }) => {
  const rest = input.drawn.filter(id => id !== input.item)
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
        configContracts.pipe(
          Effect.flatMap(contracts => client.invoke(contracts.configSet, { key: 'web.regions', value: Schema.encodeSync(RegionLayout)(layout) })),
          Effect.catch(error =>
            Effect.sync(() => toasts.show({ message: `The arrangement was not saved: ${describeError(error)} Arrange it again once the server answers.` })),
          ),
          Effect.as(ShellMessage.MovedFocus()),
        )
    }),
  )
}

/** ui-kit's Menu loads with the first time a person opens the items menu, not with the page. */
const StatusMenuChild = Component.lazy('StatusMenu', () => import('./status-menu-view.ts').then(module => module.StatusMenuView))

/** The items menu, against its button; nothing while it is closed. */
const menu = (
  h: Html.H<ShellMessage>,
  model: ShellModel,
  entries: ReadonlyArray<{ readonly id: string; readonly title: string; readonly hiddenByDefault?: boolean | undefined }>,
) =>
  model.statusMenu
    ? StatusMenuChild(h, {
        key: 'status-menu',
        props: {
          anchor: 'status-items-menu',
          items: entries.map(entry => ({ id: entry.id, title: entry.title, shown: !isHidden(model.regionLayout[statusSlot], entry) })),
        },
        onEmit: event => (event._tag === 'Ran' ? ShellMessage.RanStatusMenu({ command: event.command }) : ShellMessage.ToggledStatusMenu({ open: false })),
      })
    : null

/** The status bar's arrangement: its slot, its drag type, the edits and the menu. */
export class StatusItems {
  static readonly slot = statusSlot
  static readonly drag = statusDrag
  static readonly isHidden = isHidden
  static readonly moved = moved
  static readonly toggled = toggled
  static readonly save = SaveRegionLayout
  static readonly menu = menu
}
