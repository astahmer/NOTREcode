import { Command, Component, Mount, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { MenuTrigger } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, phoneTargets } from '@notrecode/web-plugin/design'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { Menu } from '@notrecode/web-plugin/menu'
import { pageScope } from '@notrecode/web-plugin/scoped-project'
import { Effect, Schema, Stream } from 'effect'
import { type View, viewsWatch, Workspace } from '../contracts.ts'
import { Workspaces } from '../workspace.ts'

/**
 * The view bar (VP8, the owner's B4 mockup): the views as tabs across the top of the page, the active one filled with
 * its colour and joined to a stripe of that colour under the bar (Chrome's tab groups, VS Code Peacock), the others a
 * colour dot and a name, then a `+`. A press switches; a right click opens Rename, the colours and Delete.
 *
 * A tab dragged onto another moves its view there (`page.views.move`, the half it lands on says before or after, with the
 * rail's accent insertion line), as the rail's launchers and Chrome's tab strip reorder; the tab's menu (a right click,
 * the context-menu key, a long press) offers Move left and Move right, the same command, as Firefox's tab menu does.
 *
 * It reads one thing, `views.watch`, and changes nothing itself: every action is a page command (`page.views.*`, or
 * `page.layout.reload` naming the operation to run), so the palette, WebMCP and a replay reach the same actions. A
 * switch made anywhere (the CLI, the palette, another page) arrives through the watch, and the bar asks the page to show
 * the layout the server now answers. The watch's revision tells when: it moves whenever a views change replaces the layout
 * this device reads (a switch, a preset applied even with the same active view, views turned on or off here), and never
 * on a layout save. Views off (for the installation, or for this device alone), or a server without the plugin: the bar
 * draws nothing.
 *
 * On a phone (VP11, the M1 mockup) the bar keeps only its stripe, 6 px of the active view's colour over the thread, and
 * the views are buttons at the top of the app menu: the shell draws this same item in its drawer with
 * `placement: 'drawer'`. That copy switches as the bar does and leaves following a switch made elsewhere to the bar.
 *
 * The bar also names the active view's projects on the page (`data-view-projects`, VP1, VP8), which the project-scope
 * plugin's bubbles read without importing this plugin; views off, the watch unavailable or a view naming no project
 * removes it (the shell removes it too while no view bar is drawn). The drawer's copy leaves it to the bar. A view that
 * changes through a layout reload names its projects with that layout: the shell swaps them in with it, in one pass.
 */

/** Where the item sits: the bar over the work area, or the phone drawer's views (its region's `placement` input). */
const Placement = Schema.Literals(['bar', 'drawer'])

export const ViewBarMessage = UiSchema.TaggedEnum({
  Configured: { placement: Placement },
  /** The workspace as `views.watch` answered it for this device: the current one, then one per change. */
  Watched: { workspace: Workspace, revision: Schema.Int, shown: Schema.Boolean },
  /** The watch could not be followed (the plugin off, the operation not served to this page): the bar draws nothing. */
  Unavailable: {},
  Pressed: { id: Schema.String },
  Added: {},
  OpenedMenu: { id: Schema.String },
  ToggledMenu: { open: Schema.Boolean },
  Picked: { value: Schema.String },
  TypedRename: { value: Schema.String },
  CommittedRename: {},
  CancelledRename: {},
  /** A dragged tab is over the tab `id`, on its right half (`after`) or its left one. */
  DraggedOver: { id: Schema.String, after: Schema.Boolean },
  DragLeft: { id: Schema.String },
  DragEnded: {},
  /** The tab `moved` was dropped on the tab `onto`: before it, or after it. */
  Dropped: { moved: Schema.String, onto: Schema.String, after: Schema.Boolean },
})
export type ViewBarMessage = typeof ViewBarMessage.Type

const ViewBarModel = Schema.Struct({
  /** `null` until the region's input is read: nothing is drawn, so the drawer never shows a second bar. */
  placement: Schema.NullOr(Placement),
  workspace: Schema.NullOr(Workspace),
  /** Whether views show on this device (the installation's switch, unless this device turned them off). */
  enabled: Schema.Boolean,
  /** The view this page shows (set at once by a press, so the tab lights before the server answers). */
  shown: Schema.String,
  /** The watch revision this page's layout matches; `null` before the first answer. */
  revision: Schema.NullOr(Schema.Int),
  /** The page asked for the next revision itself (a press, `+`): it already reloads, so that move reloads nothing more. */
  awaiting: Schema.Boolean,
  menuFor: Schema.String,
  menuOpen: Schema.Boolean,
  renaming: Schema.NullOr(Schema.Struct({ id: Schema.String, name: Schema.String })),
  /** Where a dragged tab would land: the tab under it and which side the insertion line takes. */
  dropAt: Schema.NullOr(Schema.Struct({ id: Schema.String, after: Schema.Boolean })),
})
type ViewBarModel = typeof ViewBarModel.Type

/** Shows the layout the server answers for this device, after `operation` ran (the arrangement shown saved first). */
const reload = (operation?: { readonly operation: string; readonly input: Readonly<Record<string, Schema.Json>> }) =>
  IslandEvents.RunCommand({ command: 'layout.reload', input: operation === undefined ? {} : { ...operation } })

/**
 * This browser's device id, the one the shell saves its layout under (`notrecode.device` in `localStorage`, minted by
 * the shell's `layout-device.ts`), so the watch answers whether views show on this device. No id yet, or no storage:
 * the installation's switch.
 */
const deviceInput = (): typeof viewsWatch.input.Type => {
  try {
    const device = globalThis.localStorage.getItem('notrecode.device')
    return device !== null && /^[A-Za-z0-9._-]{1,128}$/u.test(device) ? { device } : {}
  } catch {
    return {}
  }
}

/**
 * Names the active view's projects on the page, with the view's id so the bubbles can reorder them (`null` or none
 * removes both): the bubbles show only those. `withLayout`: the view changes through a layout reload, so the page names
 * them with the layout that view shows (the shell swaps them in the same pass), never over the layout still on screen.
 */
export const WriteViewProjects = Command.make(
  'views/WriteViewProjects',
  {
    args: { shown: Schema.NullOr(Schema.Struct({ id: Schema.String, projects: Schema.Array(Schema.String) })), withLayout: Schema.Boolean },
    mode: 'switch',
  },
  ({ shown, withLayout }) => Effect.sync(() => pageScope.setViewProjects(shown?.projects, shown?.id, withLayout)).pipe(Effect.as(Component.noop)),
)

/** The view this page shows and its projects, `null` with views off, before the watch answers or for a view with none. */
const viewProjectsOf = (model: Pick<ViewBarModel, 'workspace' | 'enabled' | 'shown'>) => {
  const workspace = model.workspace
  if (workspace === null || !model.enabled) return null
  const view = workspace.list.find(each => each.id === model.shown) ?? Workspaces.active(workspace)
  return view.projects.length === 0 ? null : { id: view.id, projects: view.projects }
}

/** The drag's data type: a tab carries its view id, and only the bar's tabs take it. */
export const viewDrag = 'application/x-notrecode-view'

type Step = Component.Step<ViewBarModel, ViewBarMessage, IslandEvents, any, any>

/**
 * The bar (never the drawer's copy) names the shown view's projects on the page; `withLayout` while the view changes
 * through a layout reload (a press, a switch made elsewhere), so they change with that layout (owner, 2026-12-18: the
 * bubbles redrew with the next view's projects, then vanished with the old layout).
 */
const publish = (step: Step, withLayout = false): Step =>
  step.model.placement === 'bar' ? step.run(WriteViewProjects.make({ shown: viewProjectsOf(step.model), withLayout })) : step

const run = (command: string, input: Readonly<Record<string, Schema.Json>>) => IslandEvents.RunCommand({ command, input })

/**
 * `id` moved to `to` (`page.views.move`), drawn there at once; the watch then answers the stored order. Nothing when it
 * is already there.
 */
const moveTo = (step: Step, id: string, to: number): Step => {
  const workspace = step.model.workspace
  const from = workspace === null ? -1 : workspace.list.findIndex(view => view.id === id)
  if (workspace === null || from === -1 || to < 0 || to >= workspace.list.length || to === from) return step.evolve({ dropAt: null })
  return step.evolve({ dropAt: null, workspace: Workspaces.moved(workspace, id, to) }).emit(run('views.move', { id, to }))
}

/** Which half of a tab (or a drawer button) a drag is over: the right one puts the dragged view after it. */
const afterHalf = (box: { readonly x: number; readonly width: number }) => box.width > 0 && box.x / box.width >= 0.5
/** Black or white ink, whichever reads on the view's own colour (WCAG relative luminance). */
const inkOn = (color: string) => {
  const channel = (at: number) => {
    const value = Number.parseInt(color.slice(at, at + 2), 16) / 255
    return value <= 0.039_28 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  }
  const luminance = 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5)
  return luminance > 0.4 ? '#111111' : '#ffffff'
}

const tabId = (id: string) => `view-tab-${id}`
const renameValue = 'views:rename'
const removeValue = 'views:remove'
const leftValue = 'views:move-left'
const rightValue = 'views:move-right'
const colorPrefix = 'views:color:'

/** A rename field opens with the whole name selected, so typing replaces it (Finder, VS Code, Linear). */
export const SelectName = Mount.make('ViewRenameSelectAll', { args: {} }, (element: Element) =>
  Effect.sync(() => {
    if (element instanceof HTMLInputElement) {
      element.focus()
      element.select()
    }
  }),
)
const selectName = SelectName({}).pipe(Mount.map(() => Component.noop))

const styles = {
  // One 28 px bar over the whole page (B4, VP8) in the app's own chrome tone (owner, 2026-12-18: not a black bar), so the
  // view's colour on the active tab and the stripe is the only colour there. A phone keeps only the stripe (VP11).
  bar: css.class({
    display: 'flex',
    flexDirection: 'column',
    flex: '0 0 auto',
    backgroundColor: 'bg-sidebar',
  }),
  tabs: css.class({
    display: 'flex',
    alignItems: 'flex-end',
    gap: 0.25,
    paddingInline: 1,
    paddingTop: 0.5,
    minWidth: 0,
    overflowX: 'auto',
    phone: { display: 'none' },
  }),
  // 3 px corners on top only: the active tab runs into the stripe below it.
  tab: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.75,
    boxSizing: 'border-box',
    height: '24px',
    paddingInline: 1.25,
    borderWidth: 0,
    borderTopLeftRadius: 'sm',
    borderTopRightRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    fontFamily: 'sans',
    fontSize: 'xs',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    // Where a dragged tab would land: the rail's accent insertion line, standing between two tabs.
    position: 'relative',
    '&[data-drop="before"]::after': { content: '""', position: 'absolute', insetBlock: '4px', left: '-2px', width: '2px', backgroundColor: 'accent' },
    '&[data-drop="after"]::after': { content: '""', position: 'absolute', insetBlock: '4px', right: '-2px', width: '2px', backgroundColor: 'accent' },
  }),
  // An inactive tab is dimmed until hovered; the active one is filled with its colour (`style`), never both classes'
  // opacity at once.
  inactive: css.class({ opacity: 0.8, _hover: { opacity: 1 } }),
  active: css.class({ fontWeight: 'medium' }),
  dot: css.class({ flex: 'none', width: '8px', height: '8px', borderRadius: 'round' }),
  add: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    boxSizing: 'border-box',
    width: '24px',
    height: '24px',
    borderWidth: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    opacity: 0.8,
    fontSize: 'sm',
    cursor: 'pointer',
    _hover: { opacity: 1 },
  }),
  stripe: css.class({ height: '3px', flex: 'none', phone: { height: '6px' } }),
  // The phone drawer's views (M1): one button per view in a row that wraps, the active one filled with its colour.
  choices: css.class({ display: 'flex', flexWrap: 'wrap', gap: 0.75, paddingInline: 1.5, paddingBottom: 1 }),
  choice: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.75,
    boxSizing: 'border-box',
    minHeight: '44px',
    paddingInline: 1.25,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'bg-hover',
    color: 'fg',
    fontFamily: 'sans',
    fontSize: 'xs',
    fontWeight: 'medium',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
    position: 'relative',
    '&[data-drop="before"]::after': { content: '""', position: 'absolute', insetBlock: '6px', left: '-4px', width: '2px', backgroundColor: 'accent' },
    '&[data-drop="after"]::after': { content: '""', position: 'absolute', insetBlock: '6px', right: '-4px', width: '2px', backgroundColor: 'accent' },
  }),
  rename: css.class({
    boxSizing: 'border-box',
    width: '120px',
    height: '20px',
    paddingInline: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg',
    fontFamily: 'sans',
    fontSize: 'xs',
  }),
  swatch: css.class({ display: 'inline-block', width: '10px', height: '10px', marginRight: 1, borderRadius: 'round', verticalAlign: 'middle' }),
}

const ViewBarDef = Html.component({ name: 'ViewBar', model: ViewBarModel, message: ViewBarMessage, events: IslandEvents })

const closed = { menuOpen: false, menuFor: '' }

export const ViewBarNoDeps = ViewBarDef.make({
  init: $ =>
    $.set({
      placement: null,
      workspace: null,
      enabled: false,
      shown: '',
      revision: null,
      awaiting: false,
      menuFor: '',
      menuOpen: false,
      renaming: null,
      dropAt: null,
    }),
  update: {
    Configured: ($, { placement }) => publish($.evolve({ placement })),
    Watched: ($, { workspace, revision, shown }) => {
      const moved = $.model.revision !== null && $.model.revision !== revision
      const own = moved && $.model.awaiting
      const next = $.evolve({ workspace, enabled: shown, shown: workspace.active, revision, awaiting: $.model.awaiting && !moved })
      // Another channel replaced the layout this device reads (a switch, a preset, views off here): the page shows the
      // layout the server now answers. The bar asks for it; the drawer's copy leaves it to the bar, so the page reloads once.
      return publish($.model.placement === 'bar' && moved && !own ? next.emit(reload()) : next, moved)
    },
    Unavailable: $ => publish($.evolve({ workspace: null, enabled: false, ...closed, renaming: null })),
    Pressed: ($, { id }) =>
      id === $.model.shown
        ? $.evolve({})
        : publish($.evolve({ shown: id, awaiting: true, ...closed }).emit(reload({ operation: 'views.switch', input: { id } })), true),
    Added: $ => {
      const count = $.model.workspace?.list.length ?? 0
      return $.evolve({ ...closed, awaiting: true }).emit(reload({ operation: 'views.create', input: { name: `View ${count + 1}`, activate: true } }))
    },
    OpenedMenu: ($, { id }) => $.evolve({ menuFor: id, menuOpen: true, renaming: null }),
    ToggledMenu: ($, { open }) => $.evolve(open ? { menuOpen: $.model.menuFor !== '' } : closed),
    Picked: ($, { value }) => {
      const view = $.model.workspace === null ? undefined : Workspaces.find($.model.workspace, $.model.menuFor)
      if (view === undefined) return $.evolve(closed)
      if (value === renameValue) return $.evolve({ ...closed, renaming: { id: view.id, name: view.name } })
      if (value === removeValue) return $.evolve(closed).emit(run('views.remove', { id: view.id }))
      if (value === leftValue || value === rightValue) {
        const from = $.model.workspace?.list.findIndex(each => each.id === view.id) ?? -1
        return moveTo($.evolve(closed), view.id, from + (value === leftValue ? -1 : 1))
      }
      if (value.startsWith(colorPrefix)) return $.evolve(closed).emit(run('views.color', { id: view.id, color: value.slice(colorPrefix.length) }))
      return $.evolve(closed)
    },
    TypedRename: ($, { value }) => ($.model.renaming === null ? $.evolve({}) : $.evolve({ renaming: { ...$.model.renaming, name: value } })),
    CommittedRename: $ => {
      const renaming = $.model.renaming
      const name = renaming?.name.trim() ?? ''
      const before = renaming === null || $.model.workspace === null ? undefined : Workspaces.find($.model.workspace, renaming.id)?.name
      if (renaming === null || name === '' || name === before) return $.evolve({ renaming: null })
      return $.evolve({ renaming: null }).emit(run('views.rename', { id: renaming.id, name }))
    },
    CancelledRename: $ => $.evolve({ renaming: null }),
    DraggedOver: ($, { id, after }) => $.evolve({ dropAt: { id, after } }),
    DragLeft: ($, { id }) => ($.model.dropAt?.id === id ? $.evolve({ dropAt: null }) : $.evolve({})),
    DragEnded: $ => $.evolve({ dropAt: null }),
    Dropped: ($, { moved, onto, after }) => {
      const rest = ($.model.workspace?.list ?? []).filter(view => view.id !== moved)
      const at = rest.findIndex(view => view.id === onto)
      return at === -1 ? $.evolve({ dropAt: null }) : moveTo($, moved, at + (after ? 1 : 0))
    },
  },
  subscriptions: () => [
    // Read per instance from its region's input (never through a shared Command layer: the bar and the drawer's copy are
    // two instances of one item, each with its own input).
    Subscription.make(
      'placement',
      Stream.fromEffect(IslandParams.use(params => Effect.succeed(ViewBarMessage.Configured({ placement: params.placement === 'drawer' ? 'drawer' : 'bar' })))),
    ),
    Subscription.make(
      'views',
      Stream.unwrap(KernelClient.use(client => Effect.sync(() => client.stream(viewsWatch, deviceInput())))).pipe(
        Stream.map(frame => ViewBarMessage.Watched(frame)),
        // A page that may not follow the views (or a server without the plugin) shows no bar, as views off does.
        Stream.catchCause(() => Stream.make(ViewBarMessage.Unavailable())),
      ),
    ),
  ],
  view: (h, model) => {
    const workspace = model.workspace
    if (workspace === null || !model.enabled || model.placement === null) return h.span([])
    /** A tab or a drawer button carries its view and takes another one dropped on it, as the rail's launchers do. */
    const reorderable = (id: string) =>
      h.button
        .attr('data-drop', model.dropAt?.id === id ? (model.dropAt.after ? 'after' : 'before') : undefined)
        .draggable({ [viewDrag]: id }, { effectAllowed: 'move' })
        .on('dragend', ViewBarMessage.DragEnded())
        .dropTarget({ accepts: [viewDrag], dropEffect: 'move' })
        .on('dragover', box => ViewBarMessage.DraggedOver({ id, after: afterHalf(box) }))
        .on('dragleave', ViewBarMessage.DragLeft({ id }))
        .on('drop', drop => {
          const moved = drop.data[viewDrag]
          return moved === undefined || moved === '' || moved === id
            ? ViewBarMessage.DragEnded()
            : ViewBarMessage.Dropped({ moved, onto: id, after: afterHalf(drop) })
        })
    const shown = workspace.list.find(view => view.id === model.shown) ?? Workspaces.active(workspace)
    if (model.placement === 'drawer')
      return h.nav
        .attr('data-view-drawer', '')
        .attr('aria-label', 'Views')
        .class(classes(styles.choices, phoneTargets))
        .children(
          ...workspace.list.map(view => {
            const active = view.id === shown.id
            const button = reorderable(view.id)
              .key(view.id)
              .attr('type', 'button')
              .attr('data-view-choice', view.id)
              .attr('aria-pressed', String(active))
              .class(styles.choice)
              .on('click', ViewBarMessage.Pressed({ id: view.id }))
            return (active ? button.style({ backgroundColor: view.color, color: inkOn(view.color) }) : button).children(
              ...(active ? [] : [h.span.class(styles.dot).style({ backgroundColor: view.color }).attr('aria-hidden', 'true')]),
              view.name,
            )
          }),
        )
    const target = Workspaces.find(workspace, model.menuFor)
    const tab = (view: View) => {
      const active = view.id === shown.id
      if (model.renaming?.id === view.id)
        return h.span
          .key(view.id)
          .class(styles.tab)
          .children(
            h.span.class(styles.dot).style({ backgroundColor: view.color }).attr('aria-hidden', 'true'),
            h.input
              .attr('type', 'text')
              .attr('data-view-rename', view.id)
              .attr('aria-label', `Rename ${view.name}`)
              .class(styles.rename)
              .value(model.renaming.name)
              .onMount(selectName)
              .on('input', ({ value }) => ViewBarMessage.TypedRename({ value }))
              .on('blur', ViewBarMessage.CommittedRename())
              .on('keydown', ({ key }) =>
                key === 'Enter' ? ViewBarMessage.CommittedRename() : key === 'Escape' ? ViewBarMessage.CancelledRename() : undefined,
              ),
          )
      const button = reorderable(view.id)
        .key(view.id)
        .attr('type', 'button')
        .attr('id', tabId(view.id))
        .attr('role', 'tab')
        .attr('aria-selected', String(active))
        .attr('data-view-tab', view.id)
        .attr('data-active', active ? '' : undefined)
        .class(classes(styles.tab, active ? styles.active : styles.inactive))
        .on('contextmenu', ViewBarMessage.OpenedMenu({ id: view.id }), { preventDefault: true })
      const filled = active ? button.style({ backgroundColor: view.color, color: inkOn(view.color) }) : button
      return MenuTrigger(h, {
        element: filled,
        props: { open: model.menuOpen && model.menuFor === view.id, popupId: 'view-menu' },
        onPress: ViewBarMessage.Pressed({ id: view.id }),
      }).children(...(active ? [] : [h.span.class(styles.dot).style({ backgroundColor: view.color }).attr('aria-hidden', 'true')]), view.name)
    }
    const at = target === undefined ? -1 : workspace.list.indexOf(target)
    const entries = [
      { value: renameValue, label: 'Rename…' },
      { value: leftValue, label: 'Move left', disabled: at <= 0 },
      { value: rightValue, label: 'Move right', disabled: at === -1 || at >= workspace.list.length - 1 },
      ...Workspaces.palette.map(color => ({ value: `${colorPrefix}${color.hex}`, label: color.name })),
      { value: removeValue, label: 'Delete view', disabled: workspace.list.length <= 1 },
    ]
    return Menu(h, {
      key: 'view-menu',
      props: {
        open: model.menuOpen && target !== undefined,
        id: 'view-menu',
        triggerId: target === undefined ? null : tabId(target.id),
        side: 'bottom',
        align: 'start',
        sideOffset: 4,
        collisionPadding: 8,
        items: entries.map(entry => ({ value: entry.value, label: entry.label, disabled: entry.disabled === true })),
      },
      onEmit: {
        Picked: ({ value }) => ViewBarMessage.Picked({ value }),
        Highlighted: () => undefined,
        RequestedQuery: () => undefined,
        Settled: () => undefined,
        RequestedOpen: () => ViewBarMessage.ToggledMenu({ open: true }),
        RequestedClose: () => ViewBarMessage.ToggledMenu({ open: false }),
      },
      view: menu =>
        h.nav
          .attr('data-view-bar', '')
          .attr('aria-label', 'Views')
          .class(styles.bar)
          .children(
            h.div
              .attr('role', 'tablist')
              .class(styles.tabs)

              .children(
                ...workspace.list.map(tab),
                h.button
                  .attr('type', 'button')
                  .attr('data-view-add', '')
                  .attr('aria-label', 'New view')
                  .attr('data-tip', 'New view')
                  .class(styles.add)
                  .on('click', ViewBarMessage.Added())
                  .children('+'),
              ),
            h.div.attr('data-view-stripe', shown.id).attr('aria-hidden', 'true').class(styles.stripe).style({ backgroundColor: shown.color }),
            menu.positioner(h.div.class(headerChip.positioner)).children(
              menu
                .popup(h.div.class(headerChip.popup))
                .attr('aria-label', target === undefined ? 'View' : `View ${target.name}`)
                .children(
                  ...entries.map(entry =>
                    menu
                      .item({ element: h.div, value: entry.value })
                      .key(entry.value)
                      .attr('data-view-action', entry.value)
                      .class(headerChip.entry)
                      .children(
                        ...(entry.value.startsWith(colorPrefix)
                          ? [
                              h.span
                                .class(styles.swatch)
                                .style({ backgroundColor: entry.value.slice(colorPrefix.length) })
                                .attr('aria-hidden', 'true'),
                            ]
                          : []),
                        entry.label,
                      ),
                  ),
                ),
            ),
          ),
    })
  },
})

/** What the bar tells the page: the island's one upward event (page commands it runs). */
export const ViewBarEvents = IslandEvents

export default { component: ViewBarNoDeps, events: ViewBarEvents } satisfies IslandModule
