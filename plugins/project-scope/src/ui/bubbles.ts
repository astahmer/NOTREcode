import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, phoneTargets, truncate } from '@notrecode/web-plugin/design'
import { iconMasks, isMask } from '@notrecode/web-plugin/icons'
import { pagePanels } from '@notrecode/web-plugin/page-panels'
import { slotSource } from '@notrecode/web-plugin/page-sources'
import { pageScope, scopedProject } from '@notrecode/web-plugin/scoped-project'
import { viewToneOf } from '@notrecode/web-plugin/view-tint'
import { Effect, Queue, Schema, Stream } from 'effect'

/**
 * The project bubbles (views-and-projects V2, V3), drawn in the rail under its `+` (`shell.rail-projects`, Discord's
 * server column): All, then one bubble per known project (`projects.list`), the lit one with Discord's pill. Under them,
 * on the lit project's tint, its name and the views that follow the project (`PanelKind.project: 'follows'`: Threads,
 * VCS): a press opens or shows that view through the page's own `panel.open`.
 *
 * The island is the one writer of the page's scoped project (`<html data-scoped-project>`, V1 decision 3), and writes it
 * only while the layout shown turns project scope on (VP4, `data-layout-project-scope`); off, it removes it, so every
 * view that follows the project shows its own picker again. The shell clears it too whenever the layout keeps scope off
 * or no project column is drawn (this plugin off, its item hidden), so no view keeps following a column that is gone.
 *
 * Juggling (VP9, VP10): focusing a tab moves the bubble to that tab's project (a thread tab's through `threads.get`, kept
 * per thread; a new-thread tab's folder), and a tab with no project leaves it. A bubble press only changes the project
 * the side views show, never a tab; the active tab's project then keeps a ring in its colour, and the apps column says
 * "Active tab: <project> · Back", which realigns. The next tab change realigns everything.
 */

const KnownProject = Schema.Struct({ path: Schema.String, name: Schema.String, position: Schema.NullOr(Schema.Int) })
type KnownProject = typeof KnownProject.Type
const decodeProjects = Schema.decodeUnknownEffect(Schema.Struct({ projects: Schema.Array(KnownProject) }))
const decodeThread = Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String, project: Schema.NullOr(Schema.String) }))

/** A view that follows the project: what its button opens and shows. */
const FollowingView = Schema.Struct({ kind: Schema.String, title: Schema.String, icon: Schema.optionalKey(Schema.String) })
type FollowingView = typeof FollowingView.Type

export const ProjectBubblesMessage = UiSchema.TaggedEnum({
  LoadedProjects: { projects: Schema.Array(KnownProject) },
  /** `projects.list` failed: the column keeps All, and its tip says why. */
  ProjectsFailed: { message: Schema.String },
  LoadedViews: { views: Schema.Array(FollowingView) },
  /** The page registry changed (a plugin's kinds registered): the following views are read again. */
  RegistryChanged: {},
  /** The layout shown turned project scope on or off. */
  LayoutScope: { on: Schema.Boolean },
  /** Another tab took the focus: its thread (`''` none) and, for a new-thread tab, its folder. */
  Focused: { thread: Schema.String, draft: Schema.String },
  /** `threads.get` named a thread's project (`null`: the thread has none). */
  ResolvedThread: { threadId: Schema.String, project: Schema.NullOr(Schema.String) },
  /** `threads.get` could not read the thread: the bubble stays where it is. */
  ResolveFailed: { threadId: Schema.String },
  /** A bubble press: `''` is All. Only the side views follow it; no tab changes. */
  ClickedBubble: { project: Schema.String },
  /** "Back": the side views follow the active tab's project again. */
  ClickedBack: {},
  ClickedView: { kind: Schema.String },
})

/** `projects.list` in the rail's order (Discord's: placed ones by position, then by name). */
export class LoadProjects extends Command.Service<LoadProjects>()('project-scope/LoadProjects', { args: {}, success: ProjectBubblesMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invokeById('projects.list', {}).pipe(
          Effect.flatMap(decodeProjects),
          Effect.map(({ projects }) =>
            ProjectBubblesMessage.LoadedProjects({
              projects: projects.toSorted(
                (left, right) =>
                  (left.position ?? Number.MAX_SAFE_INTEGER) - (right.position ?? Number.MAX_SAFE_INTEGER) || left.name.localeCompare(right.name),
              ),
            }),
          ),
          Effect.catch(error => Effect.succeed(ProjectBubblesMessage.ProjectsFailed({ message: error instanceof Error ? error.message : String(error) }))),
        )
    }),
  )
}

/** The page's views that declare they follow the project, in the registry's order. */
export class LoadViews extends Command.Service<LoadViews>()('project-scope/LoadViews', { args: {}, success: ProjectBubblesMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.succeed(() =>
      Effect.promise(() => pagePanels.views()).pipe(
        Effect.map(views =>
          ProjectBubblesMessage.LoadedViews({
            views: views.flatMap(view =>
              view.project === 'follows' ? [{ kind: view.kind, title: view.title, ...(view.icon === undefined ? {} : { icon: view.icon }) }] : [],
            ),
          }),
        ),
      ),
    ),
  )
}

/** A thread's project (`threads.get`), read once per thread: a thread never changes project (VP9). */
export class ResolveThread extends Command.Service<ResolveThread>()('project-scope/ResolveThread', {
  args: { threadId: Schema.String },
  success: ProjectBubblesMessage,
  // Only the tab focused last counts: a quicker focus change drops the read it no longer needs.
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId }: { readonly threadId: string }) =>
        client.invokeById('threads.get', { thread: threadId }).pipe(
          Effect.flatMap(decodeThread),
          Effect.map(thread => ProjectBubblesMessage.ResolvedThread({ threadId, project: thread.project })),
          Effect.catch(() => Effect.succeed(ProjectBubblesMessage.ResolveFailed({ threadId }))),
        )
    }),
  )
}

/** Writes the page's scoped project: `null` removes it (scope off), `''` is All. */
export const WriteScope = Command.make('project-scope/WriteScope', { args: { project: Schema.NullOr(Schema.String) }, mode: 'switch' }, ({ project }) =>
  Effect.sync(() => scopedProject.set(project ?? undefined)).pipe(Effect.as(Component.noop)),
)

/** Every registration change of the page's registry: a plugin's views arrive after the first frame. */
const registryChanges = Stream.callback<void>(queue =>
  Effect.acquireRelease(
    Effect.sync(() => slotSource().subscribe(() => Queue.offerUnsafe(queue, undefined))),
    unsubscribe => Effect.sync(unsubscribe),
  ),
)

const ProjectBubblesModel = Schema.Struct({
  projects: Schema.Array(KnownProject),
  problem: Schema.String,
  views: Schema.Array(FollowingView),
  /** The layout shown turns project scope on: only then does the island write the scoped project and draw. */
  layoutOn: Schema.Boolean,
  /** The project the side views follow: `''` is All. */
  scoped: Schema.String,
  /** The active tab's project; `null` while no tab named one. */
  tab: Schema.NullOr(Schema.String),
  /** The thread the focused tab shows, while its project is being read. */
  pending: Schema.String,
  /** Each thread's project as `threads.get` answered it. */
  known: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
})
type ProjectBubblesModel = typeof ProjectBubblesModel.Type

/** What the page's scoped project should be for this model: `null` while the layout keeps scope off. */
const written = (model: Pick<ProjectBubblesModel, 'layoutOn' | 'scoped'>) => WriteScope.make({ project: model.layoutOn ? model.scoped : null })

/** The active tab's project's bubble keeps a ring while a bubble press made the side views show another one (VP10). */
const ringed = (model: ProjectBubblesModel): string | null => (model.tab !== null && model.tab !== model.scoped ? model.tab : null)

/** A project's name: the one `projects.list` gives, else the folder's last segment. */
const nameOf = (model: ProjectBubblesModel, path: string) => model.projects.find(project => project.path === path)?.name ?? path.split('/').at(-1) ?? path

/** The two letters a bubble draws: a name's first two letters, or the first letter of its first two words. */
const initialsOf = (name: string) => {
  const words = name.split(/[^\p{L}\p{N}]+/u).filter(word => word !== '')
  const letters = words.length > 1 ? `${words[0]?.[0] ?? ''}${words[1]?.[0] ?? ''}` : (words[0] ?? name).slice(0, 2)
  return letters.toUpperCase()
}

const styles = {
  column: css.class({ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 0.75, width: '100%' }),
  bubbles: css.class({ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 0.75 }),
  // Discord's server icon: a 30 px plate, the rail's square, whose corners round more while it rests.
  bubble: css.class({
    position: 'relative',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    boxSizing: 'border-box',
    width: '30px',
    height: '30px',
    padding: 0,
    borderWidth: 0,
    borderRadius: 'md',
    fontFamily: 'sans',
    fontSize: 'xs',
    fontWeight: 500,
    lineHeight: 'tight',
    cursor: 'pointer',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
  }),
  all: css.class({ backgroundColor: 'bg-hover', color: 'fg-muted', _hover: { color: 'fg' } }),
  allLit: css.class({ backgroundColor: 'fg', color: 'bg' }),
  // Discord's pill: a 3 px bar on the rail's edge beside the lit bubble.
  pill: css.class({
    position: 'absolute',
    left: '-7px',
    top: '6px',
    width: '3px',
    height: '18px',
    borderRadius: 'sm',
    backgroundColor: 'fg',
    pointerEvents: 'none',
  }),
  // The project's apps (VP8): the lit project's tint, its name on top, then the views that follow it.
  apps: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 0.5,
    width: '100%',
    boxSizing: 'border-box',
    paddingBlock: 0.75,
    borderRadius: 'sm',
  }),
  appsAll: css.class({ backgroundColor: 'bg-hover', color: 'fg-muted' }),
  appsName: css.class({ maxWidth: '100%', paddingInline: 0.25, fontSize: 'xs', lineHeight: 'tight', textAlign: 'center' }),
  app: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '30px',
    height: '30px',
    padding: 0,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'inherit',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
  }),
  appGlyph: css.class({ width: '16px', height: '16px' }),
  // "Active tab: <project> · Back" (VP10): small, under the apps, the way back a link.
  activeTab: css.class({ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 0.25, fontSize: 'xs', lineHeight: 'tight', textAlign: 'center' }),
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

const ProjectBubblesDef = Html.component({ name: 'ProjectBubbles', model: ProjectBubblesModel, message: ProjectBubblesMessage, events: IslandEvents })

type Step = Component.Step<ProjectBubblesModel, typeof ProjectBubblesMessage.Type, IslandEvents, any, any>

/** The focused tab names `project` (`null`: none, which leaves the bubble): the side views realign on it (VP9). */
const align = (step: Step, project: string | null): Step => {
  if (project === null) return step.evolve({ pending: '' })
  const next = step.evolve({ tab: project, scoped: project, pending: '' })
  return next.run(written(next.model))
}

export const ProjectBubblesNoDeps = ProjectBubblesDef.make({
  init: $ => {
    const layoutOn = pageScope.layoutOn()
    const focus = pageScope.focusedTab()
    const tab = focus.thread === '' && focus.draft !== '' ? focus.draft : null
    const model: ProjectBubblesModel = {
      projects: [],
      problem: '',
      views: [],
      layoutOn,
      // The focused new-thread tab's folder names it; else a remount (a hot reload, the phone's menu) keeps the project
      // the page already scoped, and a thread tab's is read below.
      scoped: tab ?? scopedProject.current() ?? '',
      tab,
      pending: focus.thread,
      known: {},
    }
    const started = $.set(model).run(LoadProjects.make(), LoadViews.make(), written(model))
    return focus.thread === '' ? started : started.run(ResolveThread.make({ threadId: focus.thread }))
  },
  update: {
    LoadedProjects: ($, { projects }) => $.evolve({ projects, problem: '' }),
    ProjectsFailed: ($, { message }) => $.evolve({ problem: message }),
    LoadedViews: ($, { views }) => $.evolve({ views }),
    RegistryChanged: $ => $.run(LoadViews.make()),
    LayoutScope: ($, { on }) => {
      const next = $.evolve({ layoutOn: on })
      return next.run(written(next.model))
    },
    Focused: ($, { thread, draft }) => {
      if (thread === '') return align($, draft === '' ? null : draft)
      const known = $.model.known[thread]
      if (known !== undefined) return align($, known)
      return $.evolve({ pending: thread }).run(ResolveThread.make({ threadId: thread }))
    },
    ResolvedThread: ($, { threadId, project }) => {
      const next = $.evolve({ known: { ...$.model.known, [threadId]: project } })
      // A tab focused since is the one that counts: an older answer is only kept.
      return $.model.pending === threadId ? align(next, project) : next
    },
    ResolveFailed: ($, { threadId }) => ($.model.pending === threadId ? $.evolve({ pending: '' }) : $.evolve({})),
    ClickedBubble: ($, { project }) => {
      if (project === $.model.scoped) return $.evolve({})
      const next = $.evolve({ scoped: project })
      return next.run(written(next.model))
    },
    ClickedBack: $ => {
      if ($.model.tab === null || $.model.tab === $.model.scoped) return $.evolve({})
      const next = $.evolve({ scoped: $.model.tab })
      return next.run(written(next.model))
    },
    ClickedView: ($, { kind }) => $.emit(IslandEvents.OpenPanel({ kind, params: {} })),
  },
  subscriptions: () => [
    Subscription.make('layout-scope', pageScope.layoutChanges.pipe(Stream.map(on => ProjectBubblesMessage.LayoutScope({ on })))),
    Subscription.make('focus', pageScope.focusChanges.pipe(Stream.map(tab => ProjectBubblesMessage.Focused(tab)))),
    Subscription.make('registry', registryChanges.pipe(Stream.map(() => ProjectBubblesMessage.RegistryChanged()))),
  ],
  view: (h, model) => {
    // The layout keeps scope off: no column (VP4); each view that follows the project shows its own picker.
    if (!model.layoutOn) return h.span([])
    const ring = ringed(model)
    const allLit = model.scoped === ''
    const pill = () => h.span.class(styles.pill).attr('data-part', 'pill').attr('aria-hidden', 'true')
    const all = h.button
      .attr('type', 'button')
      .attr('data-project-bubble', '')
      .attr('data-lit', String(allLit))
      .attr('aria-pressed', String(allLit))
      .attr('aria-label', 'All projects')
      .attr('data-tip', model.problem === '' ? 'All projects' : `All projects · the projects could not be read: ${model.problem}`)
      .attr('data-tip-side', 'right')
      .class(classes(styles.bubble, allLit ? styles.allLit : styles.all))
      .on('click', ProjectBubblesMessage.ClickedBubble({ project: '' }))
      .children(...(allLit ? [pill()] : []), 'All')
    const bubbles = model.projects.map(project => {
      const lit = project.path === model.scoped
      const tone = viewToneOf(project.path)
      return h.button
        .key(project.path)
        .attr('type', 'button')
        .attr('data-project-bubble', project.path)
        .attr('data-lit', String(lit))
        .attr('data-ring', String(ring === project.path))
        .attr('aria-pressed', String(lit))
        .attr('aria-label', ring === project.path ? `${project.name}, the active tab's project` : project.name)
        .attr('data-tip', `${project.name} · ${project.path}`)
        .attr('data-tip-side', 'right')
        .class(classes(styles.bubble, lit ? tone.solid : tone.tint, ring === project.path && tone.ring))
        .on('click', ProjectBubblesMessage.ClickedBubble({ project: project.path }))
        .children(...(lit ? [pill()] : []), initialsOf(project.name))
    })
    const name = model.scoped === '' ? 'All' : nameOf(model, model.scoped)
    const apps = h.div
      .class(classes(styles.apps, model.scoped === '' ? styles.appsAll : viewToneOf(model.scoped).tint))
      .attr('data-project-apps', model.scoped)
      .children(
        h.span
          .class(classes(styles.appsName, truncate))
          .attr('data-part', 'apps-name')
          .attr('data-tip', model.scoped === '' ? 'All projects' : model.scoped)
          .children(name),
        ...model.views.map(view =>
          h.button
            .key(view.kind)
            .attr('type', 'button')
            .attr('data-project-app', view.kind)
            .attr('aria-label', view.title)
            .attr('data-tip', view.title)
            .attr('data-tip-side', 'right')
            .class(styles.app)
            .on('click', ProjectBubblesMessage.ClickedView({ kind: view.kind }))
            .children(
              h.span
                .class(classes(styles.appGlyph, iconMasks[view.icon !== undefined && isMask(view.icon) ? view.icon : 'command']))
                .attr('aria-hidden', 'true'),
            ),
        ),
        ...(ring === null
          ? []
          : [
              h.span
                .class(styles.activeTab)
                .attr('data-part', 'active-tab')
                .children(
                  h.span
                    .class(truncate)
                    .attr('data-tip', ring)
                    .children(`Active tab: ${nameOf(model, ring)}`),
                  h.button
                    .attr('type', 'button')
                    .attr('data-project-back', '')
                    .class(styles.back)
                    .on('click', ProjectBubblesMessage.ClickedBack())
                    .children('Back'),
                ),
            ]),
      )
    return h.div
      .class(classes(styles.column, phoneTargets))
      .attr('data-project-scope', 'rail')
      .children(
        h.div
          .class(styles.bubbles)
          .attr('role', 'group')
          .attr('aria-label', 'Projects')
          .children(all, ...bubbles),
        apps,
      )
  },
})

/** The bubbles on Effect UI: their reads go through the page's connection. */
export const ProjectBubbles = ProjectBubblesNoDeps.pipe(Component.provide([LoadProjects.layer, LoadViews.layer, ResolveThread.layer]))

export default { component: ProjectBubbles, events: IslandEvents } satisfies IslandModule
