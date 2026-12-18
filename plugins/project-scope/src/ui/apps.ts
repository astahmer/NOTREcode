import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, phoneTargets, truncate } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { pageScope, scopedProject } from '@notrecode/web-plugin/scoped-project'
import { viewToneOf } from '@notrecode/web-plugin/view-tint'
import { Effect, Schema, Stream } from 'effect'
import { FollowingView, KnownProject, ScopeParts } from './parts.ts'

/**
 * The project's apps (views-and-projects VP8, VP11): the views that follow the project (`PanelKind.project: 'follows'`,
 * today Threads and VCS history) on the scoped project's tint. Beside the rail (`compact`) it is the second 60 px
 * column, the bubbles' neighbour (`shell.rail-project-apps`), each app a glyph over a short label, the project named only
 * in its `aria-label` (the bubble beside it already shows which); in the phone's drawer it is one tinted box under the
 * bubbles' row, the project's name its first row, then a row of labelled buttons. A press opens or shows that view through the page's own `panel.open`; the app whose view is on screen
 * (`data-shown-panel-kinds`) is filled and `aria-current`.
 *
 * It reads what the bubbles write (`data-scoped-project`) and draws only while the page scopes a project, so with
 * project scope off, or the bubbles not drawn, it takes no room. When a bubble press scoped another project than the
 * active tab's, only the bubbles' ring says so (VP10).
 */

export const AppsMessage = UiSchema.TaggedEnum({
  Configured: { compact: Schema.Boolean },
  LoadedProjects: { projects: Schema.Array(KnownProject) },
  /** `projects.list` failed: the name falls back to the folder's last segment. */
  ProjectsFailed: {},
  LoadedViews: { views: Schema.Array(FollowingView) },
  /** The page registry changed (a plugin's kinds registered): the following views are read again. */
  RegistryChanged: {},
  /** The page's scoped project: `null` while scope is off. */
  ScopeChanged: { project: Schema.NullOr(Schema.String) },
  /** The panel kinds the page shows now (the focused tab's, each side dock's): their apps are marked selected. */
  ShownChanged: { kinds: Schema.Array(Schema.String) },
  ClickedView: { kind: Schema.String },
})

export class LoadAppsProjects extends Command.Service<LoadAppsProjects>()('project-scope/LoadAppsProjects', {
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

export class LoadAppsViews extends Command.Service<LoadAppsViews>()('project-scope/LoadAppsViews', { args: {}, success: AppsMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(Effect.succeed(() => ScopeParts.followingViews.pipe(Effect.map(views => AppsMessage.LoadedViews({ views })))))
}

const AppsModel = Schema.Struct({
  compact: Schema.NullOr(Schema.Boolean),
  projects: Schema.Array(KnownProject),
  views: Schema.Array(FollowingView),
  scoped: Schema.NullOr(Schema.String),
  /** The panel kinds on screen, as the shell writes them (`data-shown-panel-kinds`). */
  shown: Schema.Array(Schema.String),
})
type AppsModel = typeof AppsModel.Type

const styles = {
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
  // M1's drawer: one box on the project's tint, its name the first row, then its apps side by side.
  drawer: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, paddingInline: 1 }),
  drawerBox: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, padding: 0.5, borderRadius: 'sm' }),
  drawerApps: css.class({ display: 'flex', alignItems: 'stretch', gap: 0.5 }),
  all: css.class({ backgroundColor: 'bg-hover', color: 'fg-muted' }),
  drawerName: css.class({ paddingInline: 0.5, paddingTop: 0.25, fontSize: 'xs', fontWeight: 'medium', lineHeight: 'tight' }),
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
  // A thumb's app: as wide as the row shares, 44 px tall, its label beside its glyph.
  drawerApp: css.class({ flex: '1 1 0', gap: 0.75, height: '44px', fontSize: 'xs' }),
  glyph: css.class({ width: '16px', height: '16px', flex: 'none' }),
}

const AppsDef = Html.component({ name: 'ProjectApps', model: AppsModel, message: AppsMessage, events: IslandEvents })

export const AppsNoDeps = AppsDef.make({
  init: $ =>
    $.set({ compact: null, projects: [], views: [], scoped: scopedProject.current() ?? null, shown: [] }).run(LoadAppsProjects.make(), LoadAppsViews.make()),
  update: {
    Configured: ($, { compact }) => $.evolve({ compact }),
    LoadedProjects: ($, { projects }) => $.evolve({ projects }),
    ProjectsFailed: $ => $.evolve({}),
    LoadedViews: ($, { views }) => $.evolve({ views }),
    RegistryChanged: $ => $.run(LoadAppsViews.make()),
    ScopeChanged: ($, { project }) => $.evolve({ scoped: project }),
    ShownChanged: ($, { kinds }) => $.evolve({ shown: kinds }),
    ClickedView: ($, { kind }) => $.emit(IslandEvents.OpenPanel({ kind, params: {} })),
  },
  subscriptions: () => [
    // Where it sits, read per instance from its region's input (a Command's layer is shared by every instance).
    Subscription.make(
      'placement',
      Stream.fromEffect(IslandParams.use(params => Effect.succeed(AppsMessage.Configured({ compact: ScopeParts.compactOf(params) })))),
    ),
    Subscription.make('scope', scopedProject.changes.pipe(Stream.map(project => AppsMessage.ScopeChanged({ project: project ?? null })))),
    Subscription.make('shown', pageScope.shownKinds.pipe(Stream.map(kinds => AppsMessage.ShownChanged({ kinds })))),
    Subscription.make('registry', ScopeParts.registryChanges.pipe(Stream.map(() => AppsMessage.RegistryChanged()))),
  ],
  view: (h, model) => {
    const scoped = model.scoped
    if (scoped === null || model.compact === null) return h.span([])
    const compact = model.compact
    const name = scoped === '' ? 'All' : ScopeParts.nameOf(model.projects, scoped)
    const tint = scoped === '' ? styles.all : viewToneOf(scoped).tint
    const apps = model.views.map(view =>
      h.button
        .key(view.kind)
        .attr('type', 'button')
        .attr('data-project-app', view.kind)
        .attr('aria-current', model.shown.includes(view.kind) ? 'true' : undefined)
        .attr('data-tip', compact ? view.title : undefined)
        .attr('data-tip-side', 'right')
        .class(classes(styles.app, compact ? styles.railApp : styles.drawerApp))
        .on('click', AppsMessage.ClickedView({ kind: view.kind }))
        // The kind's own icon (its registration resolved the declared name to a mask); a kind that declares none wears the
        // generic view mark Organize rail gives it. Its title under it on the rail (truncated: the tip names it whole).
        .children(
          h.span.class(classes(styles.glyph, view.icon ?? iconMasks.panel)).attr('aria-hidden', 'true'),
          compact ? h.span.class(classes(styles.railLabel, truncate)).attr('data-part', 'app-label').children(view.title) : view.title,
        ),
    )
    if (compact)
      return h.nav
        .class(classes(styles.column, tint))
        .attr('data-project-apps', scoped)
        .attr('data-placement', 'rail')
        .attr('aria-label', `${name}: its views`)
        .children(...apps)
    // Only the drawer's box names its project, in its first row; column 2 leaves that to the bubble beside it.
    const label = h.span
      .class(classes(styles.drawerName, truncate))
      .attr('data-part', 'apps-name')
      .attr('data-tip', scoped === '' ? 'All projects' : scoped)
      .children(name)
    return h.nav
      .class(classes(styles.drawer, phoneTargets))
      .attr('data-project-apps', scoped)
      .attr('data-placement', 'drawer')
      .attr('aria-label', `${name}: its views`)
      .children(h.div.class(classes(styles.drawerBox, tint)).children(label, h.div.class(styles.drawerApps).children(...apps)))
  },
})

export const ProjectApps = AppsNoDeps.pipe(Component.provide([LoadAppsProjects.layer, LoadAppsViews.layer]))

export default { component: ProjectApps, events: IslandEvents } satisfies IslandModule
