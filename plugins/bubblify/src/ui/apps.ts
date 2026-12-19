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
 * The project's apps (views-and-projects VP8): the views that follow the project (`PanelKind.project: 'follows'`, today
 * Threads and VCS history) on the scoped project's tint, the second 60 px column beside the rail, the bubbles' neighbour
 * (`shell.rail-project-apps`), each app a glyph over a short label, the project named only in its `aria-label` (the
 * bubble beside it already shows which). A desktop part only: a phone draws no second column (VP20), its views are on its
 * bottom bar and More sheet. A press opens or shows that view through the page's own `panel.open`; the app whose view is
 * on screen (`data-shown-panel-kinds`) is filled and `aria-current`.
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

export const AppsNoDeps = AppsDef.make({
  init: $ => $.set({ projects: [], views: [], scoped: scopedProject.current() ?? null, shown: [] }).run(LoadAppsProjects.make(), LoadAppsViews.make()),
  update: {
    LoadedProjects: ($, { projects }) => $.evolve({ projects }),
    ProjectsFailed: $ => $.evolve({}),
    LoadedViews: ($, { views }) => $.evolve({ views }),
    RegistryChanged: $ => $.run(LoadAppsViews.make()),
    ScopeChanged: ($, { project }) => $.evolve({ scoped: project }),
    ShownChanged: ($, { kinds }) => $.evolve({ shown: kinds }),
    ClickedView: ($, { kind }) => $.emit(IslandEvents.OpenPanel({ kind, params: {} })),
  },
  subscriptions: () => [
    Subscription.make('scope', scopedProject.changes.pipe(Stream.map(project => AppsMessage.ScopeChanged({ project: project ?? null })))),
    Subscription.make('shown', pageScope.shownKinds.pipe(Stream.map(kinds => AppsMessage.ShownChanged({ kinds })))),
    Subscription.make('registry', ScopeParts.registryChanges.pipe(Stream.map(() => AppsMessage.RegistryChanged()))),
  ],
  view: (h, model) => {
    const scoped = model.scoped
    if (scoped === null) return h.span([])
    const name = scoped === '' ? 'All' : ScopeParts.nameOf(model.projects, scoped)
    const tint = scoped === '' ? styles.all : viewToneOf(scoped).tint
    const apps = model.views.map(view =>
      h.button
        .key(view.kind)
        .attr('type', 'button')
        .attr('data-project-app', view.kind)
        .attr('aria-current', model.shown.includes(view.kind) ? 'true' : undefined)
        .attr('data-tip', view.title)
        .attr('data-tip-side', 'right')
        .class(classes(styles.app, styles.railApp))
        .on('click', AppsMessage.ClickedView({ kind: view.kind }))
        // The kind's own icon (its registration resolved the declared name to a mask); a kind that declares none wears the
        // generic view mark Organize rail gives it. Its title under it on the rail (truncated: the tip names it whole).
        .children(
          h.span.class(classes(styles.glyph, view.icon ?? iconMasks.panel)).attr('aria-hidden', 'true'),
          h.span.class(classes(styles.railLabel, truncate)).attr('data-part', 'app-label').children(view.title),
        ),
    )
    return h.nav
      .class(classes(styles.column, tint))
      .attr('data-project-apps', scoped)
      .attr('data-placement', 'rail')
      .attr('aria-label', `${name}: its views`)
      .children(...apps)
  },
})

export const ProjectApps = AppsNoDeps.pipe(Component.provide([LoadAppsProjects.layer, LoadAppsViews.layer]))

export default { component: ProjectApps, events: IslandEvents } satisfies IslandModule
