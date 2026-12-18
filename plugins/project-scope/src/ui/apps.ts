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
 * today Threads and VCS history) on the scoped project's tint, its name on top. Beside the rail (`compact`) it is the
 * second 60 px column, the bubbles' neighbour (`shell.rail-project-apps`), each app a glyph over a short label; in the
 * phone's drawer it is one tinted box under the bubbles' row, the project's name its first row, then a row of labelled
 * buttons. A press opens or shows that view through the page's own `panel.open`; the app whose view is on screen
 * (`data-shown-panel-kinds`) is filled and `aria-current`.
 *
 * It reads what the bubbles write (`data-scoped-project`, `data-scoped-tab-project`) and draws only while the page scopes
 * a project, so with project scope off, or the bubbles not drawn, it takes no room. When a bubble press scoped another
 * project than the active tab's, it says "Active tab: <project> · Back" (VP10); Back writes the tab's project as the
 * scoped one, and the bubbles follow it.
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
  /** The active tab's project as the bubbles follow it: `null` for none. */
  TabChanged: { project: Schema.NullOr(Schema.String) },
  /** The panel kinds the page shows now (the focused tab's, each side dock's): their apps are marked selected. */
  ShownChanged: { kinds: Schema.Array(Schema.String) },
  ClickedView: { kind: Schema.String },
  ClickedBack: {},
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

/** Back: the side views follow the active tab's project again (the bubbles follow the page's scoped project). */
export const WriteBack = Command.make('project-scope/WriteBack', { args: { project: Schema.String } }, ({ project }) =>
  Effect.sync(() => scopedProject.set(project)).pipe(Effect.as(Component.noop)),
)

const AppsModel = Schema.Struct({
  compact: Schema.NullOr(Schema.Boolean),
  projects: Schema.Array(KnownProject),
  views: Schema.Array(FollowingView),
  scoped: Schema.NullOr(Schema.String),
  tab: Schema.NullOr(Schema.String),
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
  name: css.class({ maxWidth: '100%', paddingInline: 0.25, fontSize: 'xs', fontWeight: 'medium', lineHeight: 'tight', textAlign: 'center' }),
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
  // "Active tab: <project> · Back" (VP10): small, under the apps, the way back a link.
  activeTab: css.class({ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 0.25, fontSize: 'xs', lineHeight: 'tight', textAlign: 'center' }),
  drawerActiveTab: css.class({ flexDirection: 'row', justifyContent: 'space-between', paddingInline: 1, color: 'fg-muted' }),
  back: css.class({
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'inherit',
    fontSize: 'xs',
    textDecorationLine: 'underline',
    cursor: 'pointer',
  }),
}

const AppsDef = Html.component({ name: 'ProjectApps', model: AppsModel, message: AppsMessage, events: IslandEvents })

export const AppsNoDeps = AppsDef.make({
  init: $ =>
    $.set({ compact: null, projects: [], views: [], scoped: scopedProject.current() ?? null, tab: pageScope.tab() ?? null, shown: [] }).run(
      LoadAppsProjects.make(),
      LoadAppsViews.make(),
    ),
  update: {
    Configured: ($, { compact }) => $.evolve({ compact }),
    LoadedProjects: ($, { projects }) => $.evolve({ projects }),
    ProjectsFailed: $ => $.evolve({}),
    LoadedViews: ($, { views }) => $.evolve({ views }),
    RegistryChanged: $ => $.run(LoadAppsViews.make()),
    ScopeChanged: ($, { project }) => $.evolve({ scoped: project }),
    TabChanged: ($, { project }) => $.evolve({ tab: project }),
    ShownChanged: ($, { kinds }) => $.evolve({ shown: kinds }),
    ClickedView: ($, { kind }) => $.emit(IslandEvents.OpenPanel({ kind, params: {} })),
    ClickedBack: $ => {
      const tab = $.model.tab
      return tab === null || tab === $.model.scoped ? $.evolve({}) : $.run(WriteBack.make({ project: tab }))
    },
  },
  subscriptions: () => [
    // Where it sits, read per instance from its region's input (a Command's layer is shared by every instance).
    Subscription.make(
      'placement',
      Stream.fromEffect(IslandParams.use(params => Effect.succeed(AppsMessage.Configured({ compact: ScopeParts.compactOf(params) })))),
    ),
    Subscription.make('scope', scopedProject.changes.pipe(Stream.map(project => AppsMessage.ScopeChanged({ project: project ?? null })))),
    Subscription.make('tab', pageScope.tabs.pipe(Stream.map(project => AppsMessage.TabChanged({ project: project ?? null })))),
    Subscription.make('shown', pageScope.shownKinds.pipe(Stream.map(kinds => AppsMessage.ShownChanged({ kinds })))),
    Subscription.make('registry', ScopeParts.registryChanges.pipe(Stream.map(() => AppsMessage.RegistryChanged()))),
  ],
  view: (h, model) => {
    const scoped = model.scoped
    if (scoped === null || model.compact === null) return h.span([])
    const compact = model.compact
    const name = scoped === '' ? 'All' : ScopeParts.nameOf(model.projects, scoped)
    const tint = scoped === '' ? styles.all : viewToneOf(scoped).tint
    const ring = model.tab !== null && model.tab !== scoped ? model.tab : null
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
    const activeTab =
      ring === null
        ? null
        : h.span
            .class(compact ? styles.activeTab : classes(styles.activeTab, styles.drawerActiveTab))
            .attr('data-part', 'active-tab')
            .children(
              h.span
                .class(truncate)
                .attr('data-tip', ring)
                .children(`Active tab: ${ScopeParts.nameOf(model.projects, ring)}`),
              h.button.attr('type', 'button').attr('data-project-back', '').class(styles.back).on('click', AppsMessage.ClickedBack()).children('Back'),
            )
    const label = h.span
      .class(classes(compact ? styles.name : styles.drawerName, truncate))
      .attr('data-part', 'apps-name')
      .attr('data-tip', scoped === '' ? 'All projects' : scoped)
      .children(name)
    if (compact)
      return h.nav
        .class(classes(styles.column, tint))
        .attr('data-project-apps', scoped)
        .attr('data-placement', 'rail')
        .attr('aria-label', `${name}: its views`)
        .children(label, ...apps, activeTab)
    return h.nav
      .class(classes(styles.drawer, phoneTargets))
      .attr('data-project-apps', scoped)
      .attr('data-placement', 'drawer')
      .attr('aria-label', `${name}: its views`)
      .children(h.div.class(classes(styles.drawerBox, tint)).children(label, h.div.class(styles.drawerApps).children(...apps)), activeTab)
  },
})

export const ProjectApps = AppsNoDeps.pipe(Component.provide([LoadAppsProjects.layer, LoadAppsViews.layer]))

export default { component: ProjectApps, events: IslandEvents } satisfies IslandModule
