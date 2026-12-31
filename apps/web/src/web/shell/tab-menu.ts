import { Command, Mount, type View } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { Layouts, type Panel } from '@notrecode/runtime-contracts/layout'
import { Bodies } from '@notrecode/docklayout/ui/body'
import { pageCode, pagePart } from '@notrecode/web-plugin/page-part'
import { pageMenuItems } from '@notrecode/web-plugin/menu-items'
import { pageCommandId } from '@notrecode/web-plugin/palette-command'
import { PanelOffers } from '@notrecode/web-plugin/panel-offers'
import { Effect, Layer, Match, Schema } from 'effect'
import { css } from '@notrecode/design/css'
import { KernelClient } from '../kernel-client.ts'
import { ShellLayout, shellKinds } from './shell-layout.ts'
import { pageRegistry } from './page-registry.ts'
import { ShellMessage, type ShellModel } from './shell-model.ts'
import type { TabFacts } from '@notrecode/web-plugin/tab-menu-view'
import { WebKeys } from '../ui-control/key-bindings.ts'
import { ThreadAct } from './thread-tab-act.ts'

/**
 * A tab's own menu (DSH's, owner round 4; `tab-menu-view.ts` draws it and says what it offers). A right click, Shift+F10
 * or the Menu key on a tab opens it (`tab:<panel>` in the layout's `menu`); the shell reads what the menu needs to know of
 * the tab, runs the page command an entry stands for, and keeps the field a thread tab's Edit title draws. The menu, its
 * plan and the thread effects load with their first use: the page's entry carries only this.
 */

/** The menu's key in the layout's `menu`: the tab it is open for. */
const menuPrefix = 'tab:'

/**
 * The tab a layout menu key names, when it is a tab's menu. `tab:<panel>|<element id>` opens it against another control
 * than the tab: the thread's ⋯ in its top bar (DSH's, owner round 4).
 */
const keyOf = (menu: string | null): { readonly panel: string; readonly anchor: string } | undefined => {
  if (menu?.startsWith(menuPrefix) !== true) return undefined
  const [panel = '', anchor = ''] = menu.slice(menuPrefix.length).split('|')
  return { panel, anchor: anchor === '' ? `wb-tab-${panel}` : anchor }
}
const openFor = (menu: string | null): string | undefined => keyOf(menu)?.panel
/** The control the open menu hangs from (the tab, or the thread's ⋯): where the focus goes back when it closes. */
const anchorFor = (menu: string | null): string | undefined => keyOf(menu)?.anchor

/** The key that opens a tab's menu against `anchor` (an element id). */
const keyFor = (panel: string, anchor: string) => `${menuPrefix}${panel}|${anchor}`

/** The thread a tab shows: the live panel's (a thread it just created) before the tab's params catch up. */
const threadIdOf = (model: ShellModel, panel: Panel): string =>
  panel.kind === shellKinds.thread ? model.threads[panel.id]?.threadView.threadId || ShellLayout.threadOf(panel) : ''

/** Whether a view of one thread follows the focused thread or is pinned to one; a thread tab is the thread itself. */
const bindingOf = (panel: Panel): TabFacts['binding'] => {
  if (panel.kind === shellKinds.thread || pageRegistry.kind(panel.kind)?.params?.includes('threadId') !== true) return 'none'
  const threadId = panel.params['threadId']
  return typeof threadId === 'string' && threadId !== '' ? 'pinned' : 'follow'
}

/**
 * Whether a tab's menu offers Generate title: the plugin that serves it is on, and the person may manage the thread —
 * the right `threads.generateTitle` and `threads.rename` both need (`plugins/members/src/policy.ts`), read here off the
 * `threads.access` answer the page already holds. A viewer's page is never handed an entry the server would refuse, and
 * rights the page has not read yet (`null`, or a server without members) offer it: the server stays the one that decides.
 */
const generateTitleOffered = (plugins: ReadonlyArray<string>, rights: ReadonlyArray<string> | null): boolean =>
  plugins.includes('thread-titles') && (rights === null || rights.includes('manage'))

/** The keys a page command always answers to, as this keyboard prints them. */
const keysFor = (name: string): string => WebKeys.bindingLabel(WebKeys.keysOf(pageCommandId(name))[0] ?? '', WebKeys.appleKeyboard())

/** What the menu needs to know of a tab: its thread, its pin, where its group is and what Close… would close. */
const factsOf = (model: ShellModel, panel: Panel, anchor: string): TabFacts | null => {
  const layout = model.panels.layout
  const group = Layouts.groupOf(layout, panel.id)
  if (group === undefined) return null
  const threadId = threadIdOf(model, panel)
  const closable = (id: string) => id !== panel.id && layout.panels[id]?.pinned !== true
  const dock = Layouts.dockOf(layout, group.id)
  return {
    panel: panel.id,
    anchor,
    threadId,
    pinned: panel.pinned === true,
    // A thread tab's title edits in a strip; any other tab's names its kind, in a strip or a sidebar's header.
    editable: panel.kind === shellKinds.thread ? threadId !== '' && dock === undefined : true,
    generateTitle: threadId !== '' && generateTitleOffered(model.enabledPlugins, model.threads[panel.id]?.threadView.rights ?? null),
    othersClosable: group.panels.some(closable),
    rightClosable: group.panels.slice(group.panels.indexOf(panel.id) + 1).some(closable),
    place: dock ?? (Layouts.isFloating(layout, group.id) ? 'floating' : 'main'),
    maximized: layout.maximized === group.id,
    copiable: Bodies.copiable(pageRegistry.kind(panel.kind), panel.params),
    shown: group.active === panel.id && (dock === undefined || !Layouts.docksOf(layout)[dock].collapsed),
    binding: bindingOf(panel),
    placeKind: panel.kind === shellKinds.thread ? '' : panel.kind,
    pluginEntries: pageMenuItems.entries({ menu: 'tab', facts: { panel: panel.id, threadId, phoneThreadId: model.panels.phone ? threadId : '' } }),
    threadViews:
      threadId === ''
        ? []
        : PanelOffers.ofThread(pageRegistry.kinds(), { threadKind: shellKinds.thread }).map(kind => ({ kind: kind.id, title: kind.title, icon: kind.icon })),
    keys: { find: keysFor('thread.find'), turns: keysFor('thread.messages') },
    noTurns: (model.threads[panel.id]?.threadView.turns.length ?? 0) === 0,
  }
}

type H = Html.H<ShellMessage>

/** Where a right click opened the open menu (the layout's `menuPoint`): the menu opens there instead of on its tab. */
const pointOf = (layout: ShellModel['panels']): { readonly x: number; readonly y: number } | null => {
  const point = layout.menuPoint
  return point === null || point.menu !== layout.menu ? null : { x: point.x, y: point.y }
}

/**
 * ui-kit's Menu and its modal machinery stay a chunk of their own, not in the page's entry; `preload` fetches it with the
 * shell so the first press on ⋯ opens the menu at once instead of waiting on the network while the state already toggled.
 */
const TabMenuChild = pagePart('TabMenu', () => import('@notrecode/web-plugin/tab-menu-view').then(module => module.TabMenuView))

/**
 * The open tab's menu, against its tab; nothing while no tab's menu is open. Opened from the thread's ⋯ in its header, it
 * also carries the header chips that did not fit (`chips`): one ⋯ for the thread, as DSH's top bar has.
 */
const view = (h: H, model: ShellModel, options: { readonly chips: (panel: string, threadId: string) => View.Content<ShellMessage, KernelClient> }) => {
  const open = keyOf(model.panels.menu)
  const panel = open === undefined ? undefined : model.panels.layout.panels[open.panel]
  const facts = panel === undefined || open === undefined ? null : factsOf(model, panel, open.anchor)
  if (facts === null) return null
  const fromHeader = facts.threadId !== '' && facts.anchor !== `wb-tab-${facts.panel}`
  return TabMenuChild(h, {
    key: 'tab-menu',
    props: { facts, submenu: model.tabSubmenu, header: fromHeader, phone: model.panels.phone, point: pointOf(model.panels) },
    slots: fromHeader ? { chips: options.chips(facts.panel, facts.threadId) } : {},
    onEmit: event => {
      return Match.valueTags(event, {
        Ran: event => ShellMessage.RanTabMenu({ panel: facts.panel, command: event.command }),
        ToggledSubmenu: event => ShellMessage.ToggledTabSubmenu({ submenu: event.value }),
        Closed: () => ShellMessage.ClosedTabMenu({ panel: facts.panel }),
      })
    },
  })
}

const styles = {
  title: css.class({
    flex: 1,
    width: '180px',
    minWidth: 0,
    minHeight: '24px',
    paddingInline: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
    touch: { fontSize: 'base' },
  }),
}

/** Puts the caret in the title field with its text selected, as soon as the field is in the page. */
const FocusTitle = Mount.make('FocusTabTitle', { args: {} }, node =>
  Effect.sync(() => {
    if (node instanceof HTMLInputElement) {
      node.focus()
      node.select()
    }
    return ShellMessage.MovedFocus()
  }),
)

/**
 * The field a thread tab's title becomes (Rename), drawn by the layout in place of the title: Enter or leaving it
 * renames the thread, Escape leaves the title as it was. Its own press and keys stay its own, so a drag or a tab key
 * never starts from inside it.
 */
const titleField = (h: H, editing: { readonly panel: string; readonly value: string }) =>
  h.input
    .attr('type', 'text')
    .class(styles.title)
    .attr('data-tab-title-input', editing.panel)
    .attr('aria-label', 'Rename')
    .value(editing.value)
    .onMount(FocusTitle({}))
    .on('pointerdown', ShellMessage.MovedFocus())
    .on('mousedown', ShellMessage.MovedFocus())
    .on('input', ({ value }) => ShellMessage.TypedTabTitle({ value }))
    .on(
      'keydown',
      ({ key }) => {
        if (key === 'Enter') return ShellMessage.CommittedTabTitle()
        if (key === 'Escape') return ShellMessage.CancelledTabTitle()
        return undefined
      },
      { preventDefault: true },
    )
    .on('blur', ShellMessage.CommittedTabTitle())

/**
 * What a thread tab's menu does to its thread (`page.thread.rename`, `.mark`, `.copy`). The kernel calls and their
 * Schemas load with the first one (`thread-tab-acts.ts`); a failure says so in a toast with the way to retry.
 */
class ActOnThread extends Command.Service<ActOnThread>()('shell/ActOnThread', {
  args: { threadId: Schema.String, act: ThreadAct },
  success: ShellMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, act }) =>
        pageCode(() => import('./thread-tab-acts.ts')).pipe(
          Effect.flatMap(acts => acts.runThreadAct({ client, threadId, act })),
          Effect.as(ShellMessage.MovedFocus()),
        )
    }),
  )
}

/**
 * Writes the person's panel names (`web.panelNames` through `config.set`); the page follows the change back
 * (`shell-subscriptions.ts`), so every open page draws it. A failure is a toast saying to retry.
 */
class SavePanelNames extends Command.Service<SavePanelNames>()('shell/SavePanelNames', {
  args: { names: Schema.Record(Schema.String, Schema.String) },
  success: ShellMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ names }) =>
        pageCode(() => import('./save-setting.ts')).pipe(
          Effect.flatMap(({ saveSetting }) =>
            saveSetting({ client, key: 'web.panelNames', value: names, lost: 'The panel name was not saved', next: 'Rename it again' }),
          ),
          Effect.as(ShellMessage.MovedFocus()),
        )
    }),
  )
}

/** The tab menu: its view, what it reads of a tab, the title field, and the Command its thread entries run. */
export class TabMenu {
  static readonly view = view
  static readonly titleField = titleField
  static readonly openFor = openFor
  static readonly anchorFor = anchorFor
  static readonly keyFor = keyFor
  static readonly threadIdOf = threadIdOf
  static readonly generateTitleOffered = generateTitleOffered
  static readonly act = ActOnThread
  static readonly saveNames = SavePanelNames
  static readonly layer = Layer.mergeAll(ActOnThread.layer, SavePanelNames.layer)
  /** Fetches the menu chunk before its first open, so a press never opens onto a blank until the chunk lands. */
  static readonly preload = () => {
    void TabMenuChild.preload()
  }
}
