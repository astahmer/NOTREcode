import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, truncate } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { pageScope, scopedProject } from '@notrecode/web-plugin/scoped-project'
import { viewToneOf } from '@notrecode/web-plugin/view-tint'
import { Effect, Schema, Stream } from 'effect'
import { FollowingView, KnownProject, ScopeParts } from './parts.ts'

/**
 * The project's apps (views-and-projects VP8): the panels that follow the project (`PanelKind.project: 'follows'`, today
 * Threads and VCS history) on the scoped project's tint, the second 60 px column beside the rail, the bubbles' neighbour
 * (`shell.rail-project-apps`), each app a glyph over a short label, the project named only in its `aria-label` (the
 * bubble beside it already shows which). A desktop part only: a phone draws no second column (VP20), its views are on its
 * bottom bar and Search screen. A press opens or shows that view through the page's own `panel.open`; the app whose view is
 * on screen (`data-shown-panel-kinds`) is filled and `aria-current`.
 *
 * A drag onto another app moves it before or after by the half it lands on, and Alt with an arrow along the column moves
 * the focused app one place. Both keep the order through the page's own `page.layout.apps`, so the layout holds it
 * (`apps`) and a saved layout brings it back; a kind the layout does not name follows the named ones in registry order,
 * and a named kind no longer registered is skipped.
 *
 * It reads what the bubbles write (`data-scoped-project`) and draws only while the page scopes a project, so with
 * project scope off, or the bubbles not drawn, it takes no room. When a bubble press scoped another project than the
 * active tab's, only the bubbles' ring says so (VP10).
 */

export const AppsMessage = UiSchema.TaggedEnum({
  LoadedProjects: { projects: Schema.Array(KnownProject) },
  /** `projects.list` failed: the name falls back to the folder's last segment. */
  ProjectsFailed: {},
  LoadedViews: { views: Schema.Array(FollowingView) },
  /** The page registry changed (a plugin's kinds registered): the following views are read again. */
  RegistryChanged: {},
  /** The layout's app order changed (`apps`): `null` when it names none (the registry's order). */
  OrderChanged: { apps: Schema.NullOr(Schema.Array(Schema.String)) },
  /** A dragged app is over the app `kind`, on its lower half (`after`) or its upper one. */
  DraggedOver: { kind: Schema.String, after: Schema.Boolean },
  DragLeft: { kind: Schema.String },
  DragEnded: {},
  /** The app `moved` was dropped on the app `onto`: before it, or after it. */
  Dropped: { moved: Schema.String, onto: Schema.String, after: Schema.Boolean },
  /** Alt with an arrow on a focused app: it moves `by` places (−1 up, 1 down). */
  Nudged: { kind: Schema.String, by: Schema.Int },
  /** The page's scoped project: `null` while scope is off. */
  ScopeChanged: { project: Schema.NullOr(Schema.String) },
  /** The panel kinds the page shows now (the focused tab's, each side dock's): their apps are marked selected. */
  ShownChanged: { kinds: Schema.Array(Schema.String) },
  ClickedView: { kind: Schema.String },
})

export class LoadAppsProjects extends Command.Service<LoadAppsProjects>()('bubblify/LoadAppsProjects', {
  args: {},
  success: AppsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        ScopeParts.readProjects.pipe(
          Effect.provideService(KernelClient, client),
          Effect.map(projects => AppsMessage.LoadedProjects({ projects })),
          // The bubbles' All says why; the apps keep the folder's name.
          Effect.catch(() => Effect.succeed(AppsMessage.ProjectsFailed())),
        )
    }),
  )
}

export class LoadAppsViews extends Command.Service<LoadAppsViews>()('bubblify/LoadAppsViews', { args: {}, success: AppsMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(Effect.succeed(() => ScopeParts.followingViews.pipe(Effect.map(views => AppsMessage.LoadedViews({ views })))))
}

const AppsModel = Schema.Struct({
  projects: Schema.Array(KnownProject),
  views: Schema.Array(FollowingView),
  /** The panel kinds the layout orders the apps by, in its order; `null` while it names none (the registry's). */
  order: Schema.NullOr(Schema.Array(Schema.String)),
  /** Where a dragged app would land: the app under it and which side the insertion line takes. */
  dropAt: Schema.NullOr(Schema.Struct({ kind: Schema.String, after: Schema.Boolean })),
  scoped: Schema.NullOr(Schema.String),
  /** The panel kinds on screen, as the shell writes them (`data-shown-panel-kinds`). */
  shown: Schema.Array(Schema.String),
})
type AppsModel = typeof AppsModel.Type

const styles = {
  // Where a dragged app would land: the rail's accent insertion line, between two apps down the column.
  // The app is the line's containing block; the line sits in the 4 px gap between two apps.
  appDrop: css.class({
    position: 'relative',
    '&[data-drop="before"]::after': { content: '""', position: 'absolute', insetInline: '2px', top: '-3px', height: '2px', backgroundColor: 'accent' },
    '&[data-drop="after"]::after': { content: '""', position: 'absolute', insetInline: '2px', bottom: '-3px', height: '2px', backgroundColor: 'accent' },
  }),
  // VP8's column 2: 60 px beside the rail, the project's tint from top to bottom, a hairline at its edge like the rail's.
  column: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 0.5,
    flex: '0 0 auto',
    boxSizing: 'border-box',
    width: '60px',
    paddingBlock: 1,
    paddingInline: 0.5,
    overflowY: 'auto',
    scrollbarWidth: 'none',
    borderRightWidth: '1px',
    borderRightStyle: 'solid',
    borderRightColor: 'border',
  }),
  all: css.class({ backgroundColor: 'bg-hover', color: 'fg-muted' }),
  // The app whose view is shown is filled with the page's own surface, as the rail fills its selected item.
  app: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    boxSizing: 'border-box',
    padding: 0,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'inherit',
    fontFamily: 'sans',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    '&[aria-current="true"]': { backgroundColor: 'bg', color: 'fg' },
  }),
  // Column 2's app: the rail item's shape, its glyph over a short label (column 1's launchers).
  railApp: css.class({
    flexDirection: 'column',
    gap: 0.25,
    width: '100%',
    minHeight: '40px',
    paddingBlock: 0.25,
    paddingInline: 0.25,
    fontSize: '3xs',
    lineHeight: 'snug',
  }),
  railLabel: css.class({ maxWidth: '100%' }),
  glyph: css.class({ width: '16px', height: '16px', flex: 'none' }),
}

const AppsDef = Html.component({ name: 'ProjectApps', model: AppsModel, message: AppsMessage, events: IslandEvents })
type Step = Component.Step<AppsModel, typeof AppsMessage.Type, IslandEvents, any, any>

/** The drag's data type: an app carries its kind, and only the project apps take it. */
export const appDrag = 'application/x-notrecode-project-app'

/** The apps drawn: the kinds the layout's `order` names first, in its order (unknown kinds skipped), then the rest in registry order. */
const arranged = (views: ReadonlyArray<FollowingView>, order: ReadonlyArray<string> | null): ReadonlyArray<FollowingView> => {
  if (order === null) return views
  const byKind = new Map(views.map(view => [view.kind, view]))
  const named = [...new Set(order)].flatMap(kind => {
    const view = byKind.get(kind)
    return view === undefined ? [] : [view]
  })
  const namedKinds = new Set(named.map(view => view.kind))
  return [...named, ...views.filter(view => !namedKinds.has(view.kind))]
}

/** `moved` put before or after `onto` in `order`; `undefined` when either is not there or it lands where it already is. */
const placed = (order: ReadonlyArray<string>, moved: string, onto: string, after: boolean) => {
  if (moved === onto || !order.includes(moved) || !order.includes(onto)) return undefined
  const rest = order.filter(kind => kind !== moved)
  const at = rest.indexOf(onto) + (after ? 1 : 0)
  const next = [...rest.slice(0, at), moved, ...rest.slice(at)]
  return next.every((kind, index) => kind === order[index]) ? undefined : next
}

/** The apps in `apps` order drawn at once and kept in the layout through the shell's `page.layout.apps`. */
const withApps = (step: Step, apps: ReadonlyArray<string>): Step =>
  step.evolve({ order: apps }).emit(IslandEvents.RunCommand({ command: 'layout.apps', input: { apps: [...apps] } }))

/** `moved` put before or after `onto` among the apps drawn now: nothing when it lands where it already is. */
const rearranged = (step: Step, moved: string, onto: string, after: boolean): Step => {
  const next = placed(
    arranged(step.model.views, step.model.order).map(view => view.kind),
    moved,
    onto,
    after,
  )
  return next === undefined ? step.evolve({ dropAt: null }) : withApps(step.evolve({ dropAt: null }), next)
}

export const AppsNoDeps = AppsDef.make({
  init: $ =>
    $.set({
      projects: [],
      views: [],
      order: pageScope.layoutApps() ?? null,
      dropAt: null,
      scoped: scopedProject.current() ?? null,
      shown: [],
    }).run(LoadAppsProjects.make(), LoadAppsViews.make()),
  update: {
    LoadedProjects: ($, { projects }) => $.evolve({ projects }),
    ProjectsFailed: $ => $.evolve({}),
    LoadedViews: ($, { views }) => $.evolve({ views }),
    RegistryChanged: $ => $.run(LoadAppsViews.make()),
    OrderChanged: ($, { apps }) => $.evolve({ order: apps }),
    DraggedOver: ($, { kind, after }) => $.evolve({ dropAt: { kind, after } }),
    DragLeft: ($, { kind }) => ($.model.dropAt?.kind === kind ? $.evolve({ dropAt: null }) : $.evolve({})),
    DragEnded: $ => $.evolve({ dropAt: null }),
    Dropped: ($, { moved, onto, after }) => rearranged($, moved, onto, after),
    Nudged: ($, { kind, by }) => {
      const kinds = arranged($.model.views, $.model.order).map(view => view.kind)
      const at = kinds.indexOf(kind)
      const onto = at === -1 ? undefined : kinds[at + by]
      return onto === undefined ? $.evolve({}) : rearranged($, kind, onto, by > 0)
    },
    ScopeChanged: ($, { project }) => $.evolve({ scoped: project }),
    ShownChanged: ($, { kinds }) => $.evolve({ shown: kinds }),
    ClickedView: ($, { kind }) => $.emit(IslandEvents.OpenPanel({ kind, params: {} })),
  },
  subscriptions: () => [
    Subscription.make('scope', scopedProject.changes.pipe(Stream.map(project => AppsMessage.ScopeChanged({ project: project ?? null })))),
    Subscription.make('shown', pageScope.shownKinds.pipe(Stream.map(kinds => AppsMessage.ShownChanged({ kinds })))),
    Subscription.make('registry', ScopeParts.registryChanges.pipe(Stream.map(() => AppsMessage.RegistryChanged()))),
    Subscription.make('order', pageScope.layoutAppsChanges.pipe(Stream.map(apps => AppsMessage.OrderChanged({ apps: apps ?? null })))),
  ],
  view: (h, model) => {
    const scoped = model.scoped
    if (scoped === null) return h.span([])
    const name = scoped === '' ? 'All' : ScopeParts.nameOf(model.projects, scoped)
    const tint = scoped === '' ? styles.all : viewToneOf(scoped).tint
    /** Which half of an app a drag is over: the lower one puts it after. */
    const afterHalf = (box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }) =>
      box.height > 0 && box.y / box.height >= 0.5
    // Alt with the arrows along the column: up a place, down a place.
    const stepOf = (key: string, alt: boolean): number | undefined => {
      if (!alt) return undefined
      if (key === 'ArrowUp') return -1
      if (key === 'ArrowDown') return 1
      return undefined
    }
    const apps = arranged(model.views, model.order).map(view =>
      h.button
        .key(view.kind)
        .attr('type', 'button')
        .attr('data-project-app', view.kind)
        .attr('aria-current', model.shown.includes(view.kind) ? 'true' : undefined)
        .attr('data-tip', view.title)
        .attr('data-tip-side', 'right')
        .attr('data-drop', model.dropAt?.kind === view.kind ? (model.dropAt.after ? 'after' : 'before') : undefined)
        .draggable({ [appDrag]: view.kind }, { effectAllowed: 'move' })
        .on('dragend', AppsMessage.DragEnded())
        .dropTarget({ accepts: [appDrag], dropEffect: 'move' })
        .on('dragover', box => AppsMessage.DraggedOver({ kind: view.kind, after: afterHalf(box) }))
        .on('dragleave', AppsMessage.DragLeft({ kind: view.kind }))
        .on('drop', drop => {
          const moved = drop.data[appDrag]
          return moved === undefined || moved === '' ? AppsMessage.DragEnded() : AppsMessage.Dropped({ moved, onto: view.kind, after: afterHalf(drop) })
        })
        .on(
          'keydown',
          ({ key, alt }) => {
            const by = stepOf(key, alt)
            return by === undefined ? undefined : AppsMessage.Nudged({ kind: view.kind, by })
          },
          { preventDefault: true },
        )
        .class(classes(styles.app, styles.railApp, styles.appDrop))
        .on('click', AppsMessage.ClickedView({ kind: view.kind }))
        // The kind's own icon (its registration resolved the declared name to a mask); a kind that declares none wears the
        // generic view mark Organize rail gives it. Its title under it on the rail (truncated: the tip names it whole).
        .children(
          h.span.class(classes(styles.glyph, view.icon ?? iconMasks.tab)).attr('aria-hidden', 'true'),
          h.span.class(classes(styles.railLabel, truncate)).attr('data-part', 'app-label').children(view.title),
        ),
    )
    return h.nav
      .class(classes(styles.column, tint))
      .attr('data-project-apps', scoped)
      .attr('data-placement', 'rail')
      .attr('aria-label', `${name}: its panels`)
      .children(...apps)
  },
})

export const ProjectApps = AppsNoDeps.pipe(Component.provide([LoadAppsProjects.layer, LoadAppsViews.layer]))

export default { component: ProjectApps, events: IslandEvents } satisfies IslandModule
