import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, phoneTargets } from '@notrecode/web-plugin/design'
import { pageScope, scopedProject } from '@notrecode/web-plugin/scoped-project'
import { viewToneOf } from '@notrecode/web-plugin/view-tint'
import { Effect, Schema, Stream } from 'effect'
import { KnownProject, ScopeParts } from './parts.ts'

/**
 * The project bubbles (views-and-projects V2, V3), drawn at the rail's top, above its launchers (`shell.rail-projects`, Discord's
 * server column): All, then one bubble per known project (`projects.list`), the lit one with Discord's pill. While the
 * page names the active view's projects (`data-view-projects`, the views plugin's bar writes it, VP1, VP8), only those
 * show, in the view's order; absent (views off, the view names none, that plugin off), every project shows. In the
 * phone's drawer (`compact: 'false'`) the same bubbles are one row that scrolls sideways (VP11). The project's apps are
 * their own island beside the rail (`apps.ts`, VP8's second column).
 *
 * The island is the one writer of the page's scoped project (`<html data-scoped-project>`, V1 decision 3), and writes it
 * only while the layout shown turns project scope on (VP4, `data-layout-project-scope`); off, it removes it, so every
 * view that follows the project shows its own picker again. The shell clears it too whenever the layout keeps scope off
 * or no project column is drawn (this plugin off, its item hidden), so no view keeps following a column that is gone.
 * Beside it, it writes the active tab's project (`data-scoped-tab-project`), which the apps and the chip read.
 *
 * Juggling (VP9, VP10): focusing a tab moves the bubble to that tab's project (a thread tab's through `threads.get`, kept
 * per thread; a new-thread tab's folder), and a tab with no project leaves it. A bubble press only changes the project
 * the side views show, never a tab; the active tab's project then keeps a ring in its colour, and the apps say "Active
 * tab: <project> · Back". Back writes the scoped project itself; the bubbles follow it. The next tab change realigns.
 */

const decodeThread = Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String, project: Schema.NullOr(Schema.String) }))

export const ProjectBubblesMessage = UiSchema.TaggedEnum({
  /** Where the island sits: the rail (`compact`) or the phone's drawer. */
  Configured: { compact: Schema.Boolean },
  LoadedProjects: { projects: Schema.Array(KnownProject) },
  /** The active view's projects as the page names them (`null`: none named, every project shows). */
  ViewProjects: { projects: Schema.NullOr(Schema.Array(Schema.String)) },
  /** `projects.list` failed: the column keeps All, and its tip says why. */
  ProjectsFailed: { message: Schema.String },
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
  /** The page's scoped project changed (the apps' Back wrote it, `null`: the shell cleared it). */
  ScopeChanged: { project: Schema.NullOr(Schema.String) },
})

/** `projects.list` in the rail's order. */
export class LoadProjects extends Command.Service<LoadProjects>()('project-scope/LoadProjects', { args: {}, success: ProjectBubblesMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        ScopeParts.readProjects.pipe(
          Effect.provideService(KernelClient, client),
          Effect.map(projects => ProjectBubblesMessage.LoadedProjects({ projects })),
          Effect.catch(error => Effect.succeed(ProjectBubblesMessage.ProjectsFailed({ message: ScopeParts.failureText(error) }))),
        )
    }),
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

/**
 * Writes the page's scoped project (`null` removes it: scope off; `''` is All) and, beside it, the active tab's project
 * (`null` removes it), which the apps' "Active tab" and Back read.
 */
export const WriteScope = Command.make(
  'project-scope/WriteScope',
  { args: { project: Schema.NullOr(Schema.String), tab: Schema.NullOr(Schema.String) }, mode: 'switch' },
  ({ project, tab }) =>
    Effect.sync(() => {
      pageScope.setTab(project === null ? undefined : (tab ?? undefined))
      scopedProject.set(project ?? undefined)
    }).pipe(Effect.as(Component.noop)),
)

const ProjectBubblesModel = Schema.Struct({
  /** Where it sits: `null` until its region's input is read, and nothing is drawn. */
  compact: Schema.NullOr(Schema.Boolean),
  projects: Schema.Array(KnownProject),
  /** The active view's project paths in its order; `null` while the page names none (every project shows). */
  viewProjects: Schema.NullOr(Schema.Array(Schema.String)),
  problem: Schema.String,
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

/** What the page's scoped project and the active tab's should be for this model: `null` while the layout keeps scope off. */
const written = (model: Pick<ProjectBubblesModel, 'layoutOn' | 'scoped' | 'tab'>) =>
  WriteScope.make({ project: model.layoutOn ? model.scoped : null, tab: model.layoutOn ? model.tab : null })

/** The active tab's project's bubble keeps a ring while a bubble press made the side views show another one (VP10). */
const ringed = (model: ProjectBubblesModel): string | null => (model.tab !== null && model.tab !== model.scoped ? model.tab : null)

/** The bubbles drawn: the active view's projects in its order (a path `projects.list` does not know is left out), else all. */
const shownProjects = (model: Pick<ProjectBubblesModel, 'projects' | 'viewProjects'>) => {
  if (model.viewProjects === null) return model.projects
  const byPath = new Map(model.projects.map(project => [project.path, project]))
  return model.viewProjects.flatMap(path => {
    const project = byPath.get(path)
    return project === undefined ? [] : [project]
  })
}

const styles = {
  // 8 px between the rail's bubbles (owner, 2026-12-18): 30 px plates read as separate tiles, as Discord's column.
  column: css.class({ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 1, width: '100%' }),
  // The phone drawer's row (M1): the bubbles side by side, scrolling sideways past the drawer's width.
  row: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    overflowX: 'auto',
    overscrollBehavior: 'contain',
    scrollbarWidth: 'none',
    paddingInline: 1,
    paddingBlock: 0.75,
  }),
  // Discord's server icon: a plate (its size is `railBubble` or `rowBubble`), whose corners round more while it rests.
  bubble: css.class({
    position: 'relative',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: 'none',
    boxSizing: 'border-box',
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
  // The rail's bubble is 30 px; a thumb's in the drawer 44 px, the touch target itself. Each its own size, never both.
  railBubble: css.class({ width: '30px', height: '30px' }),
  rowBubble: css.class({ width: '44px', height: '44px' }),
  all: css.class({ backgroundColor: 'bg-hover', color: 'fg-muted', _hover: { color: 'fg' } }),
  allLit: css.class({ backgroundColor: 'fg', color: 'bg' }),
  // Discord's pill: a 3 px bar on the rail's edge beside the lit bubble.
  railPill: css.class({
    position: 'absolute',
    left: '-7px',
    top: '6px',
    width: '3px',
    height: '18px',
    borderRadius: 'sm',
    backgroundColor: 'fg',
    pointerEvents: 'none',
  }),
  // In the row the pill lies under the lit bubble (M1). Its own class, never combined with the rail's: two atomic classes
  // that set the same properties leave the winner to the stylesheet's order (it drew a 3 × 3 dot).
  rowPill: css.class({
    position: 'absolute',
    left: '13px',
    bottom: '-6px',
    width: '18px',
    height: '3px',
    borderRadius: 'sm',
    backgroundColor: 'fg',
    pointerEvents: 'none',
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
      compact: null,
      projects: [],
      viewProjects: pageScope.viewProjects() ?? null,
      problem: '',
      layoutOn,
      // The focused new-thread tab's folder names it; else a remount (a hot reload, the phone's menu) keeps the project
      // the page already scoped, and a thread tab's is read below.
      scoped: tab ?? scopedProject.current() ?? '',
      tab: tab ?? pageScope.tab() ?? null,
      pending: focus.thread,
      known: {},
    }
    const started = $.set(model).run(LoadProjects.make(), written(model))
    return focus.thread === '' ? started : started.run(ResolveThread.make({ threadId: focus.thread }))
  },
  update: {
    Configured: ($, { compact }) => $.evolve({ compact }),
    LoadedProjects: ($, { projects }) => $.evolve({ projects, problem: '' }),
    ViewProjects: ($, { projects }) => $.evolve({ viewProjects: projects }),
    ProjectsFailed: ($, { message }) => $.evolve({ problem: message }),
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
    // Another part wrote the scope (the apps' Back): follow it without writing it again. The shell clearing it (`null`)
    // is the layout turning scope off, which `LayoutScope` handles.
    ScopeChanged: ($, { project }) => (project === null || !$.model.layoutOn || project === $.model.scoped ? $.evolve({}) : $.evolve({ scoped: project })),
  },
  subscriptions: () => [
    // Where it sits, read per instance from its region's input (a Command's layer is shared by every instance).
    Subscription.make(
      'placement',
      Stream.fromEffect(IslandParams.use(params => Effect.succeed(ProjectBubblesMessage.Configured({ compact: ScopeParts.compactOf(params) })))),
    ),
    Subscription.make('layout-scope', pageScope.layoutChanges.pipe(Stream.map(on => ProjectBubblesMessage.LayoutScope({ on })))),
    Subscription.make(
      'view-projects',
      pageScope.viewProjectsChanges.pipe(Stream.map(projects => ProjectBubblesMessage.ViewProjects({ projects: projects ?? null }))),
    ),
    Subscription.make('focus', pageScope.focusChanges.pipe(Stream.map(tab => ProjectBubblesMessage.Focused(tab)))),
    Subscription.make(
      'scope',
      scopedProject.switches(project => ProjectBubblesMessage.ScopeChanged({ project: project ?? null })),
    ),
  ],
  view: (h, model) => {
    // The layout keeps scope off: no column (VP4); each view that follows the project shows its own picker.
    if (!model.layoutOn || model.compact === null) return h.span([])
    const compact = model.compact
    const ring = ringed(model)
    const allLit = model.scoped === ''
    const size = classes(styles.bubble, compact ? styles.railBubble : styles.rowBubble)
    const pill = () =>
      h.span
        .class(compact ? styles.railPill : styles.rowPill)
        .attr('data-part', 'pill')
        .attr('aria-hidden', 'true')
    const all = h.button
      .attr('type', 'button')
      .attr('data-project-bubble', '')
      .attr('data-lit', String(allLit))
      .attr('aria-pressed', String(allLit))
      .attr('aria-label', 'All projects')
      .attr('data-tip', model.problem === '' ? 'All projects' : `All projects · the projects could not be read: ${model.problem}`)
      .attr('data-tip-side', compact ? 'right' : 'bottom')
      .class(classes(size, allLit ? styles.allLit : styles.all))
      .on('click', ProjectBubblesMessage.ClickedBubble({ project: '' }))
      .children(...(allLit ? [pill()] : []), 'All')
    const bubbles = shownProjects(model).map(project => {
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
        .attr('data-tip-side', compact ? 'right' : 'bottom')
        .class(classes(size, lit ? tone.solid : tone.tint, ring === project.path && tone.ring))
        .on('click', ProjectBubblesMessage.ClickedBubble({ project: project.path }))
        .children(...(lit ? [pill()] : []), ScopeParts.initialsOf(project.name))
    })
    return h.div
      .class(classes(compact ? styles.column : styles.row, phoneTargets))
      .attr('data-project-scope', compact ? 'rail' : 'row')
      .attr('role', 'group')
      .attr('aria-label', 'Projects')
      .children(all, ...bubbles)
  },
})

/** The bubbles on Effect UI: their reads go through the page's connection. */
export const ProjectBubbles = ProjectBubblesNoDeps.pipe(Component.provide([LoadProjects.layer, ResolveThread.layer]))

export default { component: ProjectBubbles, events: IslandEvents } satisfies IslandModule
