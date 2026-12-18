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
 * second 60 px column, the bubbles' neighbour (`shell.rail-project-apps`); in the phone's drawer it is a row of labelled
 * buttons under the bubbles' row. A press opens or shows that view through the page's own `panel.open`.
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
  // M1's drawer: the project's name as a quiet label, then its apps side by side on its tint.
  drawer: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, paddingInline: 1 }),
  drawerApps: css.class({ display: 'flex', alignItems: 'stretch', gap: 0.5, padding: 0.5, borderRadius: 'sm' }),
  all: css.class({ backgroundColor: 'bg-hover', color: 'fg-muted' }),
  name: css.class({ maxWidth: '100%', paddingInline: 0.25, fontSize: 'xs', fontWeight: 'medium', lineHeight: 'tight', textAlign: 'center' }),
  drawerName: css.class({ paddingInline: 1, fontSize: 'xs', fontWeight: 'medium', lineHeight: 'tight', color: 'fg-subtle' }),
  app: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 0.75,
    boxSizing: 'border-box',
    width: '30px',
    height: '30px',
    padding: 0,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'inherit',
    fontFamily: 'sans',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
  }),
  // A thumb's app: as wide as the row shares, 44 px tall, its label beside its glyph.
  drawerApp: css.class({ flex: '1 1 0', width: 'auto', height: '44px' }),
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
    $.set({ compact: null, projects: [], views: [], scoped: scopedProject.current() ?? null, tab: pageScope.tab() ?? null }).run(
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
        .attr('aria-label', compact ? view.title : undefined)
        .attr('data-tip', compact ? view.title : undefined)
        .attr('data-tip-side', 'right')
        .class(compact ? styles.app : classes(styles.app, styles.drawerApp))
        .on('click', AppsMessage.ClickedView({ kind: view.kind }))
        // The kind's own icon (its registration resolved the declared name to a mask); a kind that declares none wears the
        // generic view mark Organize rail gives it.
        .children(h.span.class(classes(styles.glyph, view.icon ?? iconMasks.panel)).attr('aria-hidden', 'true'), ...(compact ? [] : [view.title])),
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
      .children(label, h.div.class(classes(styles.drawerApps, tint)).children(...apps), activeTab)
  },
})

export const ProjectApps = AppsNoDeps.pipe(Component.provide([LoadAppsProjects.layer, LoadAppsViews.layer]))

export default { component: ProjectApps, events: IslandEvents } satisfies IslandModule
