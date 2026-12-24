import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html, HtmlFiles } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, phoneTargets } from '@notrecode/web-plugin/design'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { Menu } from '@notrecode/web-plugin/menu'
import { ProjectPicker } from '@notrecode/threads/project-picker'
import { pageScope, scopedProject } from '@notrecode/web-plugin/scoped-project'
import { viewToneIndexOf, viewToneOf } from '@notrecode/web-plugin/view-tint'
import { Effect, Schema, Stream } from 'effect'
import { KnownProject, ScopeParts } from './parts.ts'

/**
 * The project bubbles (views-and-projects V2, V3), drawn at the rail's top, above its launchers (`shell.rail-projects`, Discord's
 * server column): All, then one bubble per known project (`projects.list`), the lit one with Discord's pill. While the
 * layout shown names its bubbles' projects (`projects` on the layout, VP18; the shell writes `data-layout-projects`), only
 * those show, in its order; absent, every project shows, in the rail's order. A saved layout keeps them, so applying one
 * brings its bubbles back: a "view" is a saved layout. In the
 * phone's drawer (`compact: 'false'`) the same bubbles are one row that scrolls sideways (VP11). The project's apps are
 * their own island beside the rail (`apps.ts`, VP8's second column).
 *
 * The island is the one writer of the page's scoped project (`<html data-scoped-project>`, V1 decision 3), and writes it
 * only while the layout shown turns project scope on (VP4, `data-layout-project-scope`); off, it removes it, so every
 * view that follows the project shows its own picker again. The shell clears it too whenever the layout keeps scope off
 * or no project column is drawn (this plugin off, its item hidden), so no view keeps following a column that is gone.
 * Beside it, it writes the active tab's project (`data-scoped-tab-project`), which it reads back on a remount for the ring.
 *
 * Juggling (VP9, VP10): focusing a tab moves the bubble to that tab's project (a thread tab's through `threads.get`, kept
 * per thread; a new-thread tab's folder), and a tab with no project leaves it. A bubble press changes the project
 * the side views show and, on the rail, shows the Threads view (owner, 2026-12-22), never a tab; in the phone's drawer it
 * closes the sheet instead (VP23). The active tab's project then keeps a ring in its colour until a press on it or the
 * next tab change realigns.
 *
 * A bubble dragged onto another moves its project there, before or after by the half it lands on, with the rail's accent
 * insertion line (the rail's launchers reorder so, owner 2026-12-18); All stays first and neither drags nor takes a drop.
 * Alt with an arrow along the column (across the phone's row) moves the focused bubble one place. Each is a page command:
 * while the layout names its projects, their order is the layout's (`page.layout.projects`, the shell's command, saved
 * with the layout); else the rail's own order (`page.bubblify.move`).
 *
 * A `+` ends the column (the drawer's row too): the threads plugin's folder picker (Add project) lists the known projects
 * the bubbles do not show and browses for a folder, and the pick joins the bubbles, last (a folder just added shows on its
 * own while the layout names no projects). A bubble's context menu (a right click, the context-menu key, a long press)
 * offers Remove from bubbles: the layout's list drops it (named from the bubbles shown when it had none), and the project
 * and its threads stay. Both are `page.layout.projects` with the new list.
 *
 * A project with a picture (VP17, Discord's server icons) draws it in place of the initials, the same size and shape, the
 * pill and the ring unchanged; a picture that fails to load falls back to the initials. Every project bubble's menu offers
 * Change image… (the page's own file picker, the file read here into a `data:` URL) and, while a person set one, Remove
 * image: both are `page.bubblify.image` (`projects.setImage`), drawn at once. A picture the server found in the
 * folder is not removed from the menu: detection is the threads plugin's `detectProjectImages` setting.
 */

const decodeThread = Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String, project: Schema.NullOr(Schema.String) }))

export const ProjectBubblesMessage = UiSchema.TaggedEnum({
  /** Where the island sits: the rail (`compact`) or the phone's drawer. */
  Configured: { compact: Schema.Boolean },
  LoadedProjects: { projects: Schema.Array(KnownProject) },
  /** `projects.list` failed: the column keeps All, and its tip says why. */
  ProjectsFailed: { message: Schema.String },
  /**
   * The layout shown turned project scope on or off, or named other projects for its bubbles: one message for both, since
   * a layout applied changes them together (`projects` `null`: it names none, every project shows).
   */
  ShownLayout: { on: Schema.Boolean, projects: Schema.NullOr(Schema.Array(Schema.String)) },
  /** Another tab took the focus: its thread (`''` none) and, for a new-thread tab, its folder. */
  Focused: { thread: Schema.String, draft: Schema.String },
  /** `threads.get` named a thread's project (`null`: the thread has none). */
  ResolvedThread: { threadId: Schema.String, project: Schema.NullOr(Schema.String) },
  /** `threads.get` could not read the thread: the bubble stays where it is. */
  ResolveFailed: { threadId: Schema.String },
  /** A bubble press: `''` is All. The side views follow it and the rail shows Threads; no tab changes. */
  ClickedBubble: { project: Schema.String },
  /** The page's scoped project changed (another bubbles island wrote it, `null`: the shell cleared it). */
  ScopeChanged: { project: Schema.NullOr(Schema.String) },
  /** A dragged bubble is over the bubble `path`, on its far half (`after`: below in the rail, right in the row) or near one. */
  DraggedOver: { path: Schema.String, after: Schema.Boolean },
  DragLeft: { path: Schema.String },
  DragEnded: {},
  /** The bubble `moved` was dropped on the bubble `onto`: before it, or after it. */
  Dropped: { moved: Schema.String, onto: Schema.String, after: Schema.Boolean },
  /** Alt with an arrow on a focused bubble: it moves `by` places (−1 up or left, 1 down or right). */
  Nudged: { path: Schema.String, by: Schema.Int },
  /** The `+`'s picker added `path` (a known project or a folder just added to them): it joins the bubbles, last. */
  AddedProject: { path: Schema.String },
  /** A bubble's context menu opened (`''`: it closed). */
  OpenedMenu: { path: Schema.String, x: Schema.Number, y: Schema.Number },
  ClosedMenu: {},
  /** Remove from bubbles, on the bubble whose menu is open: the layout drops the project; the project and its threads stay. */
  RemovedFromBubbles: { path: Schema.String },
  /** Change image…, on the bubble whose menu is open: the file picker opens for that project. */
  ChoseImage: { path: Schema.String },
  /** The file picker answered (`files` empty: cancelled). */
  PickedImageFiles: { files: Schema.Array(Schema.instanceOf(File)) },
  /** The picked file, read as the `data:` URL `projects.setImage` takes. */
  ImageRead: { path: Schema.String, image: Schema.String },
  /** The picked file is not a picture a project keeps: why, in words the bubble's tip shows. */
  ImageRefused: { path: Schema.String, message: Schema.String },
  /** Remove image, on the bubble whose menu is open: back to the initials (or the picture found in the folder). */
  RemovedImage: { path: Schema.String },
  /** A project's picture failed to load: its bubble draws the initials. */
  BrokeImage: { path: Schema.String },
})

/** A bubble's menu entries: the bubbles drop the project (never the project or its threads); its picture changes or goes. */
const removeValue = 'bubblify:remove-from-bubbles'
const changeImageValue = 'bubblify:change-image'
const removeImageValue = 'bubblify:remove-image'

/** The pictures a person picks: what `projects.setImage` keeps (it checks the bytes again, and an SVG's content). */
const imageAccept = 'image/png,image/jpeg,image/webp,image/svg+xml'
const maxImageBytes = 256 * 1024
const imageWords = 'Pick a PNG, JPEG, WebP or SVG image of at most 256 KB.'

/** The page's own file picker for a bubble's picture, one per placement. */
const imageInputId = (placement: string) => `project-image-input-${placement}`

/** The drag's data type: a bubble carries its project's path, and only the project bubbles take it. */
export const projectDrag = 'application/x-notrecode-project'

/**
 * The view a bubble press on the rail brings forward (owner, 2026-12-22): the threads plugin's list, which serves
 * `projects.list` the bubbles require, so it is registered whenever they draw.
 */
const threadsKind = 'threads'

/** `projects.list` in the rail's order. */
export class LoadProjects extends Command.Service<LoadProjects>()('bubblify/LoadProjects', { args: {}, success: ProjectBubblesMessage, mode: 'switch' }) {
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
export class ResolveThread extends Command.Service<ResolveThread>()('bubblify/ResolveThread', {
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

/** Opens the page's file picker: a menu entry cannot be the file input itself, since the menu closes as it is picked. */
export const OpenImagePicker = Command.make('bubblify/OpenImagePicker', { args: { id: Schema.String } }, ({ id }) =>
  Effect.sync(() => document.getElementById(id)?.click()).pipe(Effect.as(Component.noop)),
)

/**
 * Puts the focus back on the bubble Alt with an arrow moved: a browser drops the focus of a node the renderer moves, and
 * the next Alt+arrow then reached the page (the shell's next-thread key) instead of moving the bubble again. It waits a
 * frame, so the bubble is in its new place first.
 */
export const FocusBubble = Command.make('bubblify/FocusBubble', { args: { placement: Schema.String, path: Schema.String } }, ({ placement, path }) =>
  Effect.callback<void>(resume => {
    const id = requestAnimationFrame(() => resume(Effect.void))
    return Effect.sync(() => cancelAnimationFrame(id))
  }).pipe(
    Effect.andThen(
      Effect.sync(() =>
        [...document.querySelectorAll<HTMLElement>(`[data-bubblify="${placement}"] [data-project-bubble]`)]
          .find(node => node.getAttribute('data-project-bubble') === path)
          ?.focus({ preventScroll: true }),
      ),
    ),
    Effect.as(Component.noop),
  ),
)

/** The picked file as a `data:` URL, when its type and size are ones `projects.setImage` keeps. */
export class ReadImage extends Command.Service<ReadImage>()('bubblify/ReadImage', {
  args: { path: Schema.String, file: Schema.instanceOf(File) },
  success: ProjectBubblesMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ path, file }: { readonly path: string; readonly file: File }) =>
      !imageAccept.split(',').includes(file.type) || file.size > maxImageBytes
        ? Effect.succeed(ProjectBubblesMessage.ImageRefused({ path, message: imageWords }))
        : HtmlFiles.readAsDataUrl(file).pipe(
            Effect.map(image => ProjectBubblesMessage.ImageRead({ path, image })),
            Effect.orElseSucceed(() => ProjectBubblesMessage.ImageRefused({ path, message: 'The image could not be read: pick it again.' })),
          ),
    ),
  )
}

/**
 * Writes the page's scoped project (`null` removes it: scope off; `''` is All) and, beside it, the active tab's project
 * (`null` removes it), which a remount reads back to keep the ring.
 */
export const WriteScope = Command.make(
  'bubblify/WriteScope',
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
  /** The project paths the layout's bubbles show, in its order; `null` while it names none (every project shows). */
  layoutProjects: Schema.NullOr(Schema.Array(Schema.String)),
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
  /** Where a dragged bubble would land: the bubble under it and which side the insertion line takes. */
  dropAt: Schema.NullOr(Schema.Struct({ path: Schema.String, after: Schema.Boolean })),
  /** The bubble whose context menu is open; `''` none. */
  menuFor: Schema.String,
  /** Where the pointer opened the menu (client px); `null` from the keyboard, which anchors it on the bubble. */
  menuPoint: Schema.NullOr(Schema.Struct({ x: Schema.Number, y: Schema.Number })),
  /** The project the file picker is open for; `''` none. */
  imageFor: Schema.String,
  /** Why the last picked picture was not used, on that project's bubble; `''` none. */
  imageProblem: Schema.Struct({ path: Schema.String, message: Schema.String }),
  /** The projects whose picture failed to load: they draw their initials. */
  broken: Schema.Array(Schema.String),
})
type ProjectBubblesModel = typeof ProjectBubblesModel.Type

/** What the page's scoped project and the active tab's should be for this model: `null` while the layout keeps scope off. */
const written = (model: Pick<ProjectBubblesModel, 'layoutOn' | 'scoped' | 'tab'>) =>
  WriteScope.make({ project: model.layoutOn ? model.scoped : null, tab: model.layoutOn ? model.tab : null })

/** The active tab's project's bubble keeps a ring while a bubble press made the side views show another one (VP10). */
const ringed = (model: ProjectBubblesModel): string | null => (model.tab !== null && model.tab !== model.scoped ? model.tab : null)

/** The bubbles drawn: the layout's projects in its order (a path `projects.list` does not know is left out), else all. */
const shownProjects = (model: Pick<ProjectBubblesModel, 'projects' | 'layoutProjects'>) => {
  if (model.layoutProjects === null) return model.projects
  const byPath = new Map(model.projects.map(project => [project.path, project]))
  return model.layoutProjects.flatMap(path => {
    const project = byPath.get(path)
    return project === undefined ? [] : [project]
  })
}

/** `moved` put before or after `onto` in `order`; `undefined` when either is not there or it lands where it already is. */
const placed = (order: ReadonlyArray<string>, moved: string, onto: string, after: boolean) => {
  if (moved === onto || !order.includes(moved) || !order.includes(onto)) return undefined
  const rest = order.filter(path => path !== moved)
  const at = rest.indexOf(onto) + (after ? 1 : 0)
  const next = [...rest.slice(0, at), moved, ...rest.slice(at)]
  return next.every((path, index) => path === order[index]) ? undefined : next
}

/**
 * An outline in a bubble's tone around its plate: the bubble the active tab names while another drives the side panels.
 * Kept here, not in the shared tones, so the page's entry carries no class only the bubbles use.
 */
const rings = [
  css.class({ outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'agent-1', outlineOffset: '2px' }),
  css.class({ outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'agent-2', outlineOffset: '2px' }),
  css.class({ outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'agent-3', outlineOffset: '2px' }),
  css.class({ outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'agent-4', outlineOffset: '2px' }),
  css.class({ outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'agent-5', outlineOffset: '2px' }),
  css.class({ outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'agent-6', outlineOffset: '2px' }),
]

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
  // Where a dragged bubble would land: the rail's accent insertion line, in the 8 px between two bubbles (across the
  // column in the rail, down the row in the phone's drawer).
  railDrop: css.class({
    '&[data-drop="before"]::after': { content: '""', position: 'absolute', insetInline: '2px', top: '-5px', height: '2px', backgroundColor: 'accent' },
    '&[data-drop="after"]::after': { content: '""', position: 'absolute', insetInline: '2px', bottom: '-5px', height: '2px', backgroundColor: 'accent' },
  }),
  rowDrop: css.class({
    '&[data-drop="before"]::after': { content: '""', position: 'absolute', insetBlock: '4px', left: '-5px', width: '2px', backgroundColor: 'accent' },
    '&[data-drop="after"]::after': { content: '""', position: 'absolute', insetBlock: '4px', right: '-5px', width: '2px', backgroundColor: 'accent' },
  }),
  // A project's picture fills its plate, cropped to it, with the plate's own corners (VP17).
  image: css.class({ display: 'block', width: '100%', height: '100%', objectFit: 'cover', borderRadius: 'md', pointerEvents: 'none' }),
  // The page's file picker: kept in the tree for the menu to open, never shown or reached by Tab.
  fileInput: css.class({ display: 'none' }),
  visuallyHidden: css.class({
    position: 'absolute',
    width: '1px',
    height: '1px',
    overflow: 'hidden',
    clipPath: 'inset(50%)',
    whiteSpace: 'nowrap',
  }),
  // The rail's bubble is 30 px; a thumb's in the drawer 44 px, the touch target itself. Each its own size, never both.
  railBubble: css.class({ width: '30px', height: '30px' }),
  rowBubble: css.class({ width: '44px', height: '44px' }),
  all: css.class({ backgroundColor: 'bg-hover', color: 'fg-muted', _hover: { color: 'fg' } }),
  // The `+` that adds a project to the view: a quiet plate the bubbles' size, its glyph in the muted ink (Discord's Add a
  // Server at the column's end).
  add: css.class({ backgroundColor: 'transparent', color: 'fg-muted', _hover: { backgroundColor: 'bg-hover', color: 'fg' } }),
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

/** The bubbles show `projects` now: drawn at once and kept in the layout through the shell's `page.layout.projects`. */
const withLayoutProjects = (step: Step, projects: ReadonlyArray<string>): Step =>
  step.evolve({ layoutProjects: projects }).emit(IslandEvents.RunCommand({ command: 'layout.projects', input: { projects: [...projects] } }))

/**
 * `moved` before or after `onto`, drawn there at once and kept through a page command: the layout's order while it names
 * its bubbles' projects (`page.layout.projects`), else the rail's (`page.bubblify.move`, whose `before` is the project
 * now after it; none when it goes last).
 */
const reorder = (step: Step, moved: string, onto: string, after: boolean): Step => {
  const model = step.model
  if (model.layoutProjects !== null) {
    const next = placed(model.layoutProjects, moved, onto, after)
    if (next === undefined) return step.evolve({ dropAt: null })
    return withLayoutProjects(step.evolve({ dropAt: null }), next)
  }
  const next = placed(
    model.projects.map(project => project.path),
    moved,
    onto,
    after,
  )
  if (next === undefined) return step.evolve({ dropAt: null })
  const before = next[next.indexOf(moved) + 1]
  const byPath = new Map(model.projects.map(project => [project.path, project]))
  return step
    .evolve({ dropAt: null, projects: next.flatMap(path => byPath.get(path) ?? []) })
    .emit(IslandEvents.RunCommand({ command: 'bubblify.move', input: before === undefined ? { path: moved } : { path: moved, before } }))
}

/** The project `path` draws `image` now (`null`: its initials), kept through `page.bubblify.image`. */
const withImage = (step: Step, path: string, image: string | null): Step =>
  step
    .evolve({
      projects: step.model.projects.map(project =>
        project.path === path ? { ...project, image, imageSource: image === null ? null : ('set' as const) } : project,
      ),
      broken: step.model.broken.filter(each => each !== path),
      imageProblem: { path: '', message: '' },
    })
    .emit(IslandEvents.RunCommand({ command: 'bubblify.image', input: { path, image } }))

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
      layoutProjects: pageScope.layoutProjects() ?? null,
      problem: '',
      layoutOn,
      // The focused new-thread tab's folder names it; else a remount (a hot reload, the phone's menu) keeps the project
      // the page already scoped, and a thread tab's is read below.
      scoped: tab ?? scopedProject.current() ?? '',
      tab: tab ?? pageScope.tab() ?? null,
      pending: focus.thread,
      known: {},
      dropAt: null,
      menuFor: '',
      menuPoint: null,
      imageFor: '',
      imageProblem: { path: '', message: '' },
      broken: [],
    }
    const started = $.set(model).run(LoadProjects.make(), written(model))
    return focus.thread === '' ? started : started.run(ResolveThread.make({ threadId: focus.thread }))
  },
  update: {
    Configured: ($, { compact }) => $.evolve({ compact }),
    LoadedProjects: ($, { projects }) => $.evolve({ projects, problem: '', broken: [] }),
    ProjectsFailed: ($, { message }) => $.evolve({ problem: message }),
    ShownLayout: ($, { on, projects }) => {
      const next = $.evolve({ layoutProjects: projects, layoutOn: on })
      // A layout whose bubbles leave out the project the side views follow: they follow the active tab's project when
      // it has a bubble, else All, as Remove from bubbles does; never a project no bubble shows.
      const { scoped, tab } = next.model
      if (on && projects !== null && scoped !== '' && !projects.includes(scoped)) {
        const back = next.evolve({ scoped: tab !== null && projects.includes(tab) ? tab : '' })
        return back.run(written(back.model))
      }
      return on === $.model.layoutOn ? next : next.run(written(next.model))
    },
    Focused: ($, { thread, draft }) => {
      // The mount already asks for this thread's project: the first value repeats it unless the focus moved meanwhile.
      if (thread !== '' && thread === $.model.pending) return $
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
    // On the rail a press shows Threads too (owner, 2026-12-22), the lit bubble pressed again included; in the phone's
    // More sheet (`compact: false`) the choice is the sheet's whole job: it closes on the press, opens no panel, so the
    // person sees the filtered page (VP23). The long press's menu (`OpenedMenu`) is no choice and leaves it open.
    ClickedBubble: ($, { project }) => {
      const inSheet = $.model.compact === false
      const shown = inSheet ? IslandEvents.RunCommand({ command: 'menu.close', input: {} }) : IslandEvents.OpenPanel({ kind: threadsKind, params: {} })
      const next = project === $.model.scoped ? $.evolve({}) : $.evolve({ scoped: project }).run(written({ ...$.model, scoped: project }))
      return next.emit(shown)
    },
    // Another part wrote the scope (the other placement's bubbles): follow it without writing it again. The shell clearing it (`null`)
    // is the layout turning scope off, which `ShownLayout` handles.
    ScopeChanged: ($, { project }) => (project === null || !$.model.layoutOn || project === $.model.scoped ? $.evolve({}) : $.evolve({ scoped: project })),
    DraggedOver: ($, { path, after }) => $.evolve({ dropAt: { path, after } }),
    DragLeft: ($, { path }) => ($.model.dropAt?.path === path ? $.evolve({ dropAt: null }) : $.evolve({})),
    DragEnded: $ => $.evolve({ dropAt: null }),
    Dropped: ($, { moved, onto, after }) => reorder($, moved, onto, after),
    Nudged: ($, { path, by }) => {
      const shown = shownProjects($.model).map(project => project.path)
      const onto = shown[shown.indexOf(path) + by]
      return onto === undefined || shown.indexOf(path) === -1
        ? $.evolve({})
        : reorder($, path, onto, by > 0).run(FocusBubble.make({ placement: $.model.compact === false ? 'row' : 'rail', path }))
    },
    AddedProject: ($, { path }) => {
      const { layoutProjects } = $.model
      // With no list every known project shows, the folder just added too, once the projects are read again.
      if (layoutProjects === null) return $.evolve({}).run(LoadProjects.make())
      if (layoutProjects.includes(path)) return $.evolve({})
      return withLayoutProjects($, [...layoutProjects, path]).run(LoadProjects.make())
    },
    OpenedMenu: ($, { path, x, y }) =>
      shownProjects($.model).some(project => project.path === path)
        ? // The context-menu key reports no pointer (0, 0): the menu then hangs off the bubble.
          $.evolve({ menuFor: path, menuPoint: x === 0 && y === 0 ? null : { x, y } })
        : $.evolve({ menuFor: '', menuPoint: null }),
    ClosedMenu: $ => $.evolve({ menuFor: '', menuPoint: null }),
    RemovedFromBubbles: ($, { path }) => {
      // With no list yet, the layout starts one from the bubbles shown, less this one.
      const shown = $.model.layoutProjects ?? shownProjects($.model).map(project => project.path)
      const closed = $.evolve({ menuFor: '', menuPoint: null })
      if (!shown.includes(path)) return closed
      const next = withLayoutProjects(
        closed,
        shown.filter(each => each !== path),
      )
      // The side views followed the project the bubbles no longer show: they go back to All.
      if (next.model.scoped !== path) return next
      const all = next.evolve({ scoped: '' })
      return all.run(written(all.model))
    },
    ChoseImage: ($, { path }) =>
      $.evolve({ menuFor: '', menuPoint: null, imageFor: path }).run(OpenImagePicker.make({ id: imageInputId($.model.compact === false ? 'row' : 'rail') })),
    PickedImageFiles: ($, { files }) => {
      const file = files[0]
      const path = $.model.imageFor
      const next = $.evolve({ imageFor: '' })
      return file === undefined || path === '' ? next : next.run(ReadImage.make({ path, file }))
    },
    ImageRead: ($, { path, image }) => withImage($, path, image),
    ImageRefused: ($, { path, message }) => $.evolve({ imageProblem: { path, message } }),
    RemovedImage: ($, { path }) => withImage($.evolve({ menuFor: '', menuPoint: null }), path, null),
    BrokeImage: ($, { path }) => ($.model.broken.includes(path) ? $.evolve({}) : $.evolve({ broken: [...$.model.broken, path] })),
  },
  subscriptions: () => [
    // Where it sits, read per instance from its region's input (a Command's layer is shared by every instance).
    Subscription.make(
      'placement',
      Stream.fromEffect(IslandParams.use(params => Effect.succeed(ProjectBubblesMessage.Configured({ compact: ScopeParts.compactOf(params) })))),
    ),
    Subscription.make(
      'shown-layout',
      pageScope.shownLayoutChanges.pipe(Stream.map(shown => ProjectBubblesMessage.ShownLayout({ on: shown.on, projects: shown.projects ?? null }))),
    ),
    Subscription.make('focus', pageScope.focusChanges.pipe(Stream.map(tab => ProjectBubblesMessage.Focused(tab)))),
    Subscription.make('scope', scopedProject.changes.pipe(Stream.map(project => ProjectBubblesMessage.ScopeChanged({ project: project ?? null })))),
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
    /** Which half of a bubble a drag is over: the lower one in the rail, the right one in the row puts it after. */
    const afterHalf = (box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }) =>
      compact ? box.height > 0 && box.y / box.height >= 0.5 : box.width > 0 && box.x / box.width >= 0.5
    // Alt with the arrows along the bubbles' axis: down the rail's column, across the drawer's row.
    const steps: Readonly<Record<string, number>> = compact ? { ArrowUp: -1, ArrowDown: 1 } : { ArrowLeft: -1, ArrowRight: 1 }
    const placement = compact ? 'rail' : 'row'
    const bubbleId = (index: number) => `project-bubble-${placement}-${index}`
    const shown = shownProjects(model)
    const menuAt = shown.findIndex(project => project.path === model.menuFor)
    const menuProject = shown[menuAt]
    // The open menu's entries: the picture's, then the bubbles'.
    const entries = [
      ...(menuProject === undefined ? [] : [{ value: changeImageValue, label: 'Change image…' }]),
      ...(menuProject?.imageSource === 'set' ? [{ value: removeImageValue, label: 'Remove image' }] : []),
      ...(menuProject === undefined ? [] : [{ value: removeValue, label: 'Remove from bubbles' }]),
    ]
    const bubbles = shown.map((project, index) => {
      const lit = project.path === model.scoped
      const tone = viewToneOf(project.path)
      const path = project.path
      const image = project.image ?? null
      const problem = model.imageProblem.path === path ? model.imageProblem.message : ''
      // Its picture in place of the initials (VP17), until it fails to load.
      const face =
        image !== null && !model.broken.includes(path)
          ? h.img
              .attr('src', image)
              .attr('alt', '')
              .attr('data-project-image', path)
              .attr('draggable', 'false')
              .class(styles.image)
              .on('error', ProjectBubblesMessage.BrokeImage({ path }))
          : ScopeParts.initialsOf(project.name)
      const button = h.button
        .key(project.path)
        .attr('id', bubbleId(index))
        .attr('data-drop', model.dropAt?.path === path ? (model.dropAt.after ? 'after' : 'before') : undefined)
        .draggable({ [projectDrag]: path }, { effectAllowed: 'move' })
        .on('dragend', ProjectBubblesMessage.DragEnded())
        .dropTarget({ accepts: [projectDrag], dropEffect: 'move' })
        .on('dragover', box => ProjectBubblesMessage.DraggedOver({ path, after: afterHalf(box) }))
        .on('dragleave', ProjectBubblesMessage.DragLeft({ path }))
        .on('drop', drop => {
          const moved = drop.data[projectDrag]
          return moved === undefined || moved === ''
            ? ProjectBubblesMessage.DragEnded()
            : ProjectBubblesMessage.Dropped({ moved, onto: path, after: afterHalf(drop) })
        })
        .on(
          'keydown',
          ({ key, alt }) => {
            const by = alt ? steps[key] : undefined
            return by === undefined ? undefined : ProjectBubblesMessage.Nudged({ path, by })
          },
          { preventDefault: true },
        )
        .attr('type', 'button')
        .attr('data-project-bubble', project.path)
        .attr('data-lit', String(lit))
        .attr('data-ring', String(ring === project.path))
        .attr('aria-pressed', String(lit))
        .attr('aria-label', ring === project.path ? `${project.name}, the active tab's project` : project.name)
        .attr('data-tip', problem === '' ? `${project.name} · ${project.path}` : `${project.name} · ${problem}`)
        .attr('data-tip-side', compact ? 'right' : 'bottom')
        .class(
          classes(
            size,
            compact ? styles.railDrop : styles.rowDrop,
            lit ? tone.solid : tone.tint,
            ring === project.path && (rings[viewToneIndexOf(project.path)] ?? false),
          ),
        )
        .on('click', ProjectBubblesMessage.ClickedBubble({ project: project.path }))
        .children(...(lit ? [pill()] : []), face)
      // A right click, the context-menu key or a long press opens its menu: Change image…, Remove image, Remove from bubbles.
      return (
        button
          .attr('aria-haspopup', 'menu')
          .attr('aria-expanded', String(model.menuFor === path))
          // Where its menu opened, readable as state: `x,y` at the pointer, absent when it hangs off the bubble.
          .attr('data-menu-point', model.menuFor === path && model.menuPoint !== null ? `${model.menuPoint.x},${model.menuPoint.y}` : undefined)
          .on('contextmenu', ({ x, y }) => ProjectBubblesMessage.OpenedMenu({ path, x, y }), { preventDefault: true })
      )
    })
    // The page's file picker for Change image…: hidden, opened by the entry, read here into a `data:` URL.
    const imageInput = h.input
      .key('project-image-input')
      .attr('id', imageInputId(placement))
      .attr('type', 'file')
      .attr('accept', imageAccept)
      .attr('tabindex', '-1')
      .attr('aria-hidden', 'true')
      .class(styles.fileInput)
      .value('')
      .on('change', ({ files }) => ProjectBubblesMessage.PickedImageFiles({ files: [...files] }))
    const imageProblem = model.imageProblem.message
    // What went wrong with the picked picture, read aloud and readable as state; the bubble's tip shows it too.
    const problemStatus = h.span
      .key('project-image-problem')
      .attr('role', 'status')
      .attr('data-project-image-problem', imageProblem === '' ? undefined : model.imageProblem.path)
      .class(styles.visuallyHidden)
      .children(imageProblem)
    // The threads plugin's Add project picker, told to leave out the bubbles shown and to add to them instead.
    const add = h.span
      .key('project-add')
      .attr('data-project-add', placement)
      .children(
        ProjectPicker(h, {
          key: 'project-add',
          props: {
            id: `project-add-${placement}`,
            mode: 'add',
            project: '',
            threadId: '',
            addLabel: 'Add a project to the bubbles',
            exclude: shown.map(project => project.path),
            railTrigger: classes(size, styles.add),
            side: compact ? 'right' : 'bottom',
          },
          onEmit: event => (event._tag === 'Added' ? ProjectBubblesMessage.AddedProject({ path: event.path }) : undefined),
        }),
      )
    const menuOpen = menuAt !== -1
    return Menu(h, {
      key: `project-menu-${placement}`,
      props: {
        open: menuOpen,
        id: `project-menu-${placement}`,
        triggerId: menuOpen ? bubbleId(menuAt) : null,
        // A right click opens it where the pointer is, as a desktop context menu does; the keyboard, on the bubble.
        ...(model.menuPoint === null ? {} : { anchor: { x: model.menuPoint.x, y: model.menuPoint.y, width: 0, height: 0 } }),
        side: compact ? 'right' : 'bottom',
        align: 'start',
        sideOffset: 4,
        collisionPadding: 8,
        items: entries.map(entry => ({ ...entry, disabled: false })),
      },
      onEmit: {
        Picked: ({ value }) => {
          if (value === removeValue) return ProjectBubblesMessage.RemovedFromBubbles({ path: model.menuFor })
          if (value === changeImageValue) return ProjectBubblesMessage.ChoseImage({ path: model.menuFor })
          if (value === removeImageValue) return ProjectBubblesMessage.RemovedImage({ path: model.menuFor })
          return ProjectBubblesMessage.ClosedMenu()
        },
        Highlighted: () => undefined,
        RequestedQuery: () => undefined,
        Settled: () => undefined,
        RequestedOpen: () => undefined,
        RequestedClose: () => ProjectBubblesMessage.ClosedMenu(),
      },
      view: menu =>
        h.div
          .class(classes(compact ? styles.column : styles.row, phoneTargets))
          .attr('data-bubblify', placement)
          .attr('role', 'group')
          .attr('aria-label', 'Projects')
          .children(
            all,
            ...bubbles,
            add,
            imageInput,
            problemStatus,
            menu.positioner(h.div.key('project-menu').class(headerChip.positioner)).children(
              menu
                .popup(h.div.class(headerChip.popup))
                .attr('aria-label', `Project ${menuProject?.name ?? ''}`)
                .children(
                  ...entries.map(entry =>
                    menu
                      .item({ element: h.div, value: entry.value })
                      .key(entry.value)
                      .attr('data-project-action', entry.value)
                      .class(headerChip.entry)
                      .children(entry.label),
                  ),
                ),
            ),
          ),
    })
  },
})

/** The bubbles on Effect UI: their reads go through the page's connection. */
export const ProjectBubbles = ProjectBubblesNoDeps.pipe(Component.provide([LoadProjects.layer, ResolveThread.layer, ReadImage.layer]))

export default { component: ProjectBubbles, events: IslandEvents } satisfies IslandModule
