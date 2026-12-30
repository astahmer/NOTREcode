import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html, HtmlCommand } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { Clock, Effect, Layer, Schema, Stream } from 'effect'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { panelClasses, PanelParts } from '@notrecode/web-plugin/panel'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, phoneTargets, settingsNote } from '@notrecode/web-plugin/design'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { Menu, type MenuParts } from '@notrecode/web-plugin/menu'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { describeError } from '@notrecode/web-plugin/errors'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { stackReadable, stackText } from '@notrecode/web-plugin/stack-card'
import { switchControl } from '@notrecode/web-plugin/switch'
import { TextKit } from '@notrecode/runtime-contracts/text'
import {
  LandAllOutcome,
  LandingProject,
  type LandingRow,
  type LandingSpare,
  LandingState,
  type SpareHeld,
  workspacesDiff,
  workspacesAutoLand,
  workspacesLandAll,
  workspacesLanding,
  workspacesRemove,
} from '../contracts.ts'
import { landRefusal } from './land-refusal.ts'

/**
 * The Workspaces panel, a landing board (owner round 50; `plugins/workspace/README.md`): every project, one
 * collapsible section each with its counts and its Land all ready in the header (DSH's Workspaces repository header,
 * Linear's collapsible groups), one row per thread workspace — its thread's title, what it holds, how far its base moved
 * ahead, one state with the reason (GitHub's merge box), Land, its Review and a `⋯` — and filters by state across every
 * project (DSH's Needs you / Ready / Stale / Blocked tabs, Graphite's inbox sections). Everything it shows is
 * `workspaces.landing`'s answer; every write is an operation behind the page's confirmation. The filter and the folded
 * projects are this panel's own URL state, so two panels keep their own.
 */

/** The write waiting for its confirmation: nothing lands or goes until the person answers. */
const PendingWrite = Schema.Struct({
  action: Schema.Literals(['land', 'land-all', 'remove']),
  /** The thread for one workspace's write, the project for Land all. */
  target: Schema.String,
})

export const WorkspacesMessage = UiSchema.TaggedEnum({
  Loaded: { projects: Schema.Array(LandingProject), activity: Schema.Literals(['known', 'unknown']), now: Schema.Number },
  /** The filter and the folded projects a link, a reload or Back carry. */
  ReadUrl: { state: Schema.String, folded: Schema.Array(Schema.String) },
  PickedFilter: { state: Schema.String },
  ToggledProject: { project: Schema.String },
  /** A project's short spare reason was pressed: its whole sentence replaces it, until a second press. */
  ToggledSpareWhy: { project: Schema.String },
  ClickedRefresh: {},
  ClickedLand: { thread: Schema.String, base: Schema.String, pending: Schema.NullOr(Schema.Int) },
  ClickedLandAll: { project: Schema.String },
  /** The project header's Auto: each ready thread lands by itself once its checks passed. */
  ToggledAutoLand: { project: Schema.String, enabled: Schema.Boolean },
  /** Land all's plan: the ready workspaces it would land, before the person confirms. */
  Planned: { project: Schema.String, name: Schema.String, outcomes: Schema.Array(LandAllOutcome) },
  LandedAll: { outcomes: Schema.Array(LandAllOutcome) },
  ClickedOpenThread: { thread: Schema.String },
  ClickedReview: { thread: Schema.String },
  LoadedDiff: { thread: Schema.String, patch: Schema.String, truncated: Schema.Boolean },
  ClickedDiff: { thread: Schema.String },
  ClickedRemove: { thread: Schema.String, path: Schema.String },
  OpenedMenu: { thread: Schema.String },
  ClosedMenu: {},
  ClickedCopyPath: { path: Schema.String },
  Copied: { message: Schema.String },
  Cancelled: {},
  Confirmed: {},
  /** `landing.enqueue` answered: the entry it queued for this thread, and where it stands. */
  Queued: { thread: Schema.String, status: Schema.String },
  Removed: { name: Schema.String },
  Failed: { message: Schema.String },
})

/**
 * This panel's URL state (`p.workspace.<panel>.state`, `.folded`): the state it filters on (`''` for all) and the
 * projects it folds, so a link and a reload open the same board and two panels keep their own (writing-plugins rule 7).
 */
export const workspacesUrl = PanelUrl.make({
  plugin: 'workspace',
  fields: { state: Schema.String, folded: PanelUrl.list },
  defaults: { state: '', folded: [] },
})

/** How long the board waits for `workspaces.landing` before it says so instead of showing its skeleton forever. */
const readDeadline = '30 seconds'

/**
 * The board: `workspaces.landing`, read with the time it answered, so a row's age is the read's. A read with no answer
 * by the deadline is an error with Retry (owner r70 #2: the skeleton stayed while every working copy was scanned).
 */
export class LoadBoard extends Command.Service<LoadBoard>()('workspaces-island/LoadBoard', {
  args: {},
  success: WorkspacesMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(workspacesLanding, {}).pipe(
          Effect.flatMap(board =>
            Effect.map(Clock.currentTimeMillis, now => WorkspacesMessage.Loaded({ projects: board.projects, activity: board.activity, now })),
          ),
          Effect.catch(error => Effect.succeed(WorkspacesMessage.Failed({ message: describeError(error) }))),
          Effect.timeoutOrElse({
            duration: readDeadline,
            orElse: () =>
              Effect.succeed(
                WorkspacesMessage.Failed({
                  message:
                    'The workspaces did not answer within 30 s. Retry; if it hangs again, `notre ops run workspaces.landing` in a terminal shows what it waits on.',
                }),
              ),
          }),
        )
    }),
  )
}

/** `workspaces.diff` for one workspace: the patch it shows, or why it could not read it. */
export class LoadDiff extends Command.Service<LoadDiff>()('workspaces-island/LoadDiff', {
  args: { thread: Schema.String },
  success: WorkspacesMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ thread }: { readonly thread: string }) =>
        client.invoke(workspacesDiff, { thread }).pipe(
          Effect.match({
            onSuccess: diff => WorkspacesMessage.LoadedDiff({ thread, patch: diff.patch, truncated: diff.truncated }),
            onFailure: error => WorkspacesMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** The row's Copy path: the directory onto the clipboard, or the path to copy by hand when the browser refuses. */
export class CopyPath extends Command.Service<CopyPath>()('workspaces-island/CopyPath', {
  args: { path: Schema.String },
  success: WorkspacesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ path }: { readonly path: string }) =>
      Effect.map(copyText(path), done => WorkspacesMessage.Copied({ message: done ? `Copied ${path}` : `The browser refused the clipboard: ${path}` })),
    ),
  )
}

/** Land, Land all and Remove ask first: a person answers in the page dialog, and their answer is `Confirmed` or `Cancelled`. */
export class AskConfirm extends Command.Service<AskConfirm>()('workspaces-island/AskConfirm', {
  args: { title: Schema.String, body: Schema.String, confirmLabel: Schema.String, danger: Schema.Boolean },
  success: WorkspacesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return (input: { readonly title: string; readonly body: string; readonly confirmLabel: string; readonly danger: boolean }) =>
        askPerson<typeof WorkspacesMessage.Type>(dialogs, {
          plugin: 'workspaces',
          title: input.title,
          body: input.body,
          confirmLabel: input.confirmLabel,
          tone: input.danger ? 'danger' : 'primary',
          yes: WorkspacesMessage.Confirmed(),
          no: WorkspacesMessage.Cancelled(),
          busy: message => WorkspacesMessage.Failed({ message }),
        })
    }),
  )
}

/**
 * What `landing.enqueue` answers: the entry it queued, or nothing. The same shape the thread's Land decodes
 * (`ui/workspace-chip.ts`), and the one `landing.ts` takes server-side.
 */
const EnqueueAnswer = Schema.Struct({ integration: Schema.Struct({ status: Schema.String }) })

/** `landing.enqueue`: queues one workspace for landing, then the board is read again. */
export class Land extends Command.Service<Land>()('workspaces-island/Land', {
  args: { thread: Schema.String },
  success: WorkspacesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ thread }: { readonly thread: string }) =>
        client.invokeById('landing.enqueue', { source: 'thread', thread }).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(EnqueueAnswer)),
          Effect.map(({ integration }): typeof WorkspacesMessage.Type => WorkspacesMessage.Queued({ thread, status: integration.status })),
          Effect.catch(error => Effect.succeed(WorkspacesMessage.Failed({ message: landRefusal(error) }))),
        )
    }),
  )
}

/** `workspaces.autoLand`: the project's Auto on or off, then the board is read again. */
export class SetAutoLand extends Command.Service<SetAutoLand>()('workspaces-island/SetAutoLand', {
  args: { project: Schema.String, enabled: Schema.Boolean },
  success: WorkspacesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ project, enabled }: { readonly project: string; readonly enabled: boolean }) =>
        client.invoke(workspacesAutoLand, { project, enabled }).pipe(
          Effect.match({
            onSuccess: () => WorkspacesMessage.ClickedRefresh(),
            onFailure: error => WorkspacesMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `workspaces.landAll` without `confirm`: the plan the confirmation lists. Nothing lands. */
export class PlanLandAll extends Command.Service<PlanLandAll>()('workspaces-island/PlanLandAll', {
  args: { project: Schema.String, name: Schema.String },
  success: WorkspacesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ project, name }: { readonly project: string; readonly name: string }) =>
        client.invoke(workspacesLandAll, { project }).pipe(
          Effect.match({
            onSuccess: plan => WorkspacesMessage.Planned({ project, name, outcomes: plan.outcomes }),
            onFailure: error => WorkspacesMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `workspaces.landAll` with `confirm: true`: every ready workspace of the project lands, one after the other. */
export class LandAll extends Command.Service<LandAll>()('workspaces-island/LandAll', {
  args: { project: Schema.String },
  success: WorkspacesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ project }: { readonly project: string }) =>
        client.invoke(workspacesLandAll, { project, confirm: true }).pipe(
          Effect.match({
            onSuccess: landed => WorkspacesMessage.LandedAll({ outcomes: landed.outcomes }),
            onFailure: error => WorkspacesMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `workspaces.remove`: deletes the workspace directory and its record; the person confirmed first. */
export class Remove extends Command.Service<Remove>()('workspaces-island/Remove', {
  args: { thread: Schema.String },
  success: WorkspacesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ thread }: { readonly thread: string }) =>
        client.invoke(workspacesRemove, { thread, confirm: true }).pipe(
          Effect.match({
            onSuccess: removed => WorkspacesMessage.Removed({ name: removed.name }),
            onFailure: error => WorkspacesMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** The state glyph's dot: ink for ready, the one colour for what needs the person or is blocked, hollow for the rest. */
const dotBase = { display: 'inline-block', flex: 'none', width: '8px', height: '8px', borderRadius: 'round', boxSizing: 'border-box' } as const

/**
 * A finger's 44 px around a control too small for it (owner, 27 Dec): an overlay that grows out of the control's own box
 * by as much as it lacks, so the header keeps the height its words need and a press still lands where a finger aims.
 */
const fingerArea = { content: '""', position: 'absolute', inset: 'min(0px, calc((100% - 44px) / 2))' } as const

/**
 * The overlay on both things that make a phone a phone: a coarse pointer with no hover, and a narrow window (a wide phone in
 * landscape has the first alone, a narrow desktop window the second).
 */
const fingerReach = { touch: { '&::after': fingerArea }, phone: { '&::after': fingerArea } } as const

const styles = {
  /** The filters, then one section per project, 20 px apart as the page's groups are. */
  board: css.class({ display: 'flex', flexDirection: 'column', gap: 2.5, minWidth: 0 }),
  /** The board's Refresh, at the end of the filter row. */
  refresh: css.class({ marginInlineStart: 'auto' }),
  /** One project: its header row, then its table of workspaces. */
  project: css.class({ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }),
  /** The header's lines: the name's line, the counts, then the project's controls; a phone stacks them 2 px apart. */
  projectHead: css.class({ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0, flexWrap: 'wrap', phone: { gap: 0.5 } }),
  /** The project's own controls: pushed to the line's end, and under everything on a phone. */
  projectActions: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.5,
    flexWrap: 'wrap',
    minWidth: 0,
    marginInlineStart: 'auto',
    phone: { marginInlineStart: 0 },
  }),
  /** The disclosure's line: the chevron and the project's name on one centre line, the name's own line on a phone. */
  projectLine: css.class({ display: 'inline-flex', alignItems: 'center', gap: 1, minWidth: 0, flex: '0 1 auto', phone: { flexBasis: '100%' } }),
  /** The disclosure's chevron: the one control that folds a project. */
  toggle: css.class({
    position: 'relative',
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '24px',
    height: '24px',
    margin: 0,
    marginInlineStart: '-4px',
    padding: 0,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    font: 'inherit',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    ...fingerReach,
    // Grow the hit area toward the name while leaving the arrow aligned with the rows below.
    phone: { ...fingerReach.phone, width: 'tap', paddingInlineEnd: '20px', marginInlineEnd: '-20px', zIndex: 1 },
  }),
  chevron: css.class({
    color: 'fg-subtle',
    transitionProperty: 'transform',
    transitionDuration: 'fast',
    transitionTimingFunction: 'out',
    '[aria-expanded="false"] > &': { transform: 'rotate(-90deg)' },
  }),
  /** A cut name reads whole in place: a pointer's rest shows it, a finger's press unfolds it (the stack's row text). */
  projectName: css.class({
    position: 'relative',
    margin: 0,
    minWidth: 0,
    fontSize: 'md',
    fontWeight: 'semibold',
    color: 'fg',
    // stackText clips it, so the 44 px target is its own box's padding rather than an overlay clipped away.
    phone: { minHeight: 'tap', paddingBlock: 1.5, boxSizing: 'border-box' },
  }),
  /** On a phone the counts sit below the project's name, so neither takes width from the other. */
  counts: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 1.25,
    minWidth: 0,
    color: 'fg-muted',
    fontSize: 'sm',
    phone: { flexBasis: '100%', rowGap: 0.5 },
  }),
  count: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.5, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }),
  /**
   * The spare workspaces' line: two words while all is as it should be, and the whole sentence once pressed. Unlike a
   * count it holds a reason, so it wraps.
   */
  spare: css.class({
    position: 'relative',
    minWidth: 0,
    margin: 0,
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    color: 'inherit',
    font: 'inherit',
    textAlign: 'start',
    overflowWrap: 'anywhere',
    cursor: 'pointer',
    _hover: { color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px', borderRadius: 'xs' },
    ...fingerReach,
  }),
  dot: css.class(dotBase, {
    backgroundColor: 'fg',
    '&[data-state="needs-you"]': { backgroundColor: 'warning' },
    '&[data-state="blocked"]': { backgroundColor: 'danger' },
    '&[data-state="stale"]': { backgroundColor: 'transparent', borderWidth: '1.5px', borderStyle: 'solid', borderColor: 'fg-subtle' },
    '&[data-state="clean"]': { backgroundColor: 'border-strong' },
  }),
  /** DSH's row grid: the thread, what it holds, its state, its actions (as wide as a stale row's three); on a phone the cells stack. */
  row: css.class({
    boxSizing: 'border-box',
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) 9.5rem 13rem 13.5rem',
    alignItems: 'center',
    columnGap: 2,
    rowGap: 0.75,
    minHeight: '52px',
    paddingBlock: 1.25,
    paddingInline: 2,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
    _hover: { backgroundColor: 'bg-hover' },
    paneNarrow: { gridTemplateColumns: 'minmax(0, 1fr)', paddingInline: 1.5 },
    phone: { gridTemplateColumns: 'minmax(0, 1fr)', paddingInline: 1.5 },
  }),
  thread: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0 }),
  titleLine: css.class({ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }),
  /** The thread's title is the link to the thread. */
  title: css.class({
    position: 'relative',
    minWidth: 0,
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'md',
    fontWeight: 'medium',
    textAlign: 'left',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    _hover: { textDecoration: 'underline', textUnderlineOffset: '2px' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px', borderRadius: 'xs' },
    // It clips its ellipsis, so the target is the button's own height, not an overlay the clip would cut.
    phone: { minWidth: 'tap', minHeight: 'tap' },
  }),
  meta: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  work: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    minWidth: 0,
    fontSize: 'sm',
    fontVariantNumeric: 'tabular-nums',
    paneNarrow: { gridColumn: '1 / -1', flexDirection: 'row', gap: 1.5 },
    phone: { gridColumn: '1 / -1', flexDirection: 'row', gap: 1.5 },
  }),
  pending: css.class({ color: 'fg', whiteSpace: 'nowrap', '&[data-none]': { color: 'fg-muted' } }),
  behind: css.class({ color: 'fg-muted', whiteSpace: 'nowrap', '&[data-behind]': { color: 'warning-ink' } }),
  state: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    minWidth: 0,
    paneNarrow: { gridColumn: '1 / -1' },
    phone: { gridColumn: '1 / -1' },
  }),
  stateLabel: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.75, fontSize: 'sm', color: 'fg', whiteSpace: 'nowrap' }),
  reason: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs', minWidth: 0, overflowWrap: 'anywhere' }),
  actions: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 0.5,
    paneNarrow: { justifyContent: 'flex-start' },
    phone: { justifyContent: 'flex-start' },
  }),
  /** The row's diff, under it across every column. */
  detail: css.class({ gridColumn: '1 / -1', display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }),
  menuDanger: css.class({ color: 'danger-ink', _hover: { backgroundColor: 'danger-subtle' } }),
  patch: css.class({
    margin: 0,
    padding: 1.5,
    backgroundColor: 'bg-code',
    borderRadius: 'md',
    fontFamily: 'mono',
    fontSize: 'xs',
    lineHeight: 'code',
    maxHeight: '320px',
    overflow: 'auto',
    whiteSpace: 'pre',
  }),
}

const WorkspacesModel = Schema.Struct({
  projects: Schema.Array(LandingProject),
  activity: Schema.Literals(['known', 'unknown']),
  now: Schema.Number,
  /** The state the rows are filtered on; `''` shows every row. */
  filter: Schema.String,
  /** Projects whose table is folded in this panel. */
  folded: Schema.Array(Schema.String),
  diffOf: Schema.String,
  patch: Schema.String,
  truncated: Schema.Boolean,
  pending: Schema.NullOr(PendingWrite),
  /** The row whose `⋯` menu is open, `''` for none: one menu at a time. */
  menu: Schema.String,
  /** The project whose whole spare reason is shown instead of its two words, `''` for none. */
  why: Schema.String,
  notice: Schema.String,
  error: Schema.String,
  /** The first read has not answered yet. */
  reading: Schema.Boolean,
  busy: Schema.Boolean,
})

type WorkspacesModel = typeof WorkspacesModel.Type

const WorkspacesDef = Html.component({ name: 'Workspaces', model: WorkspacesModel, message: WorkspacesMessage, events: IslandEvents })

const stateLabels = {
  'needs-you': 'Needs you',
  ready: 'Ready to land',
  blocked: 'Blocked',
  stale: 'Stale',
  clean: 'Nothing to land',
} satisfies Record<LandingState, string>

/** The filters in their order: what needs the person first, `All` last (DSH's tabs). */
const filterOrder: ReadonlyArray<{ readonly value: string; readonly label: string; readonly count: (counts: LandingProject['counts']) => number }> = [
  { value: 'needs-you', label: 'Needs you', count: counts => counts.needsYou },
  { value: 'ready', label: 'Ready', count: counts => counts.ready },
  { value: 'blocked', label: 'Blocked', count: counts => counts.blocked },
  { value: 'stale', label: 'Stale', count: counts => counts.stale },
  { value: 'clean', label: 'Done', count: counts => counts.clean },
]

const isState = Schema.is(LandingState)

/** A link's state that names no state reads as All, never an error. */
const filterOf = (state: string): string => (isState(state) ? state : '')

const total = (projects: ReadonlyArray<LandingProject>, count: (counts: LandingProject['counts']) => number) =>
  projects.reduce((sum, project) => sum + count(project.counts), 0)

const rowCount = (projects: ReadonlyArray<LandingProject>) => projects.reduce((sum, project) => sum + project.rows.length, 0)

const shown = (model: WorkspacesModel, project: LandingProject): ReadonlyArray<LandingRow> =>
  model.filter === '' ? project.rows : project.rows.filter(row => row.state === model.filter)

const findRow = (model: WorkspacesModel, thread: string) => model.projects.flatMap(project => project.rows).find(row => row.thread === thread)

/** What one Land says: where the entry it queued stands, in a reader's words, and nothing else. */
const queuedNotice = (status: string): string =>
  status === 'queued' ? 'Queued for landing.' : status === 'running' ? 'Running in the landing queue.' : `The landing queue holds it: ${status}.`

const landedAllNotice = (outcomes: ReadonlyArray<LandAllOutcome>): string => {
  const queued = outcomes.filter(outcome => outcome.outcome === 'queued').length
  const rest = outcomes.filter(outcome => outcome.outcome !== 'queued')
  if (rest.length === 0) return `Queued ${TextKit.plural({ count: queued, one: 'workspace' })} for landing.`
  return `Queued ${queued} of ${outcomes.length}; ${rest.map(outcome => `${outcome.title === '' ? outcome.thread : outcome.title}: ${outcome.note}`).join('; ')}.`
}

/** The row's `⋯` control, so closing the menu by Escape puts the caret back on it. */
const menuRef = (thread: string) => Html.ref(`workspace-row-menu-${thread}`, 'button')

const returnFocus = (thread: string) => HtmlCommand.Focus.make({ ref: menuRef(thread) }).pipe(Command.asNoop)

const nameOf = (row: LandingRow) => (row.title.trim() === '' ? row.workspace : row.title)

const baseName = (base: string): string => {
  const named = base.startsWith('refs/') ? (base.split('/').at(-1) ?? base) : base
  return /^[0-9a-f]{12,}$/.test(named) ? named.slice(0, 8) : named
}

const dot = WorkspacesDef.fragment((h, state: LandingState) => h.span.attr('aria-hidden', 'true').attr('data-state', state).class(styles.dot))

/** Why a project keeps fewer spare workspaces than it asks for, in two words the page can afford. */
const spareWords = { disk: 'low disk', landing: 'landing check running', setup: 'setup failed' } satisfies Record<SpareHeld['reason'], string>

/** A project's spare workspaces, said short: how many of how many, then why not more; null when nothing holds it back. */
const spareText = (spare: LandingSpare | null): string | null =>
  spare === null || spare.held === null ? null : `${spare.ready} of ${spare.size} spare · ${spareWords[spare.held.reason]}`

/** A project's counts in its header: the states it holds, a zero never drawn (DSH's `drawnCount`), then its spares. */
const countsView = WorkspacesDef.fragment((h, model: WorkspacesModel, project: LandingProject) => {
  const spare = spareText(project.spare)
  const held = project.spare?.held ?? null
  const open = model.why === project.project
  return h.span
    .attr('data-project-counts', project.project)
    .attr('data-tip', project.project)
    .class(styles.counts)
    .children(
      ...filterOrder.flatMap(filter => {
        const count = filter.count(project.counts)
        const state = filter.value
        if (count === 0 || !isState(state)) return []
        return [h.span.key(state).attr('data-count', state).class(styles.count).children(dot(h, state), `${count} ${filter.label.toLowerCase()}`)]
      }),
      // A project that keeps what it asked for says nothing: the setting's own row is where the number belongs.
      ...(spare === null || held === null
        ? []
        : [
            h.button
              .key('spare')
              .attr('type', 'button')
              .attr('data-spare', '')
              .attr('data-spare-open', open ? '' : undefined)
              .attr('aria-expanded', String(open))
              .attr('data-tip', open ? undefined : held.text)
              .attr('aria-label', open ? spare : `${spare}. ${held.text}`)
              .class(styles.spare)
              .on('click', () => WorkspacesMessage.ToggledSpareWhy({ project: project.project }))
              .children(open ? held.text : spare),
          ]),
    )
})

const rowActions = [
  { value: 'open-thread', label: 'Open thread' },
  { value: 'diff', label: 'Show diff' },
  { value: 'copy-path', label: 'Copy path' },
  { value: 'remove', label: 'Remove workspace…' },
]

const pickedAction = (row: LandingRow, action: string) => {
  if (action === 'open-thread') return WorkspacesMessage.ClickedOpenThread({ thread: row.thread })
  if (action === 'diff') return WorkspacesMessage.ClickedDiff({ thread: row.thread })
  if (action === 'copy-path') return WorkspacesMessage.ClickedCopyPath({ path: row.path })
  return WorkspacesMessage.ClickedRemove({ thread: row.thread, path: row.path })
}

/** The row's `⋯`: Open thread, Diff, Copy path, then the destructive Remove last. */
const rowMenu = WorkspacesDef.fragment((h, row: LandingRow, open: boolean) => {
  const name = nameOf(row)
  return Menu(h, {
    key: `row-menu-${row.thread}`,
    props: { open, id: `workspace-row-menu-${row.thread}`, items: rowActions, side: 'bottom', align: 'end' },
    onEmit: {
      Picked: ({ value }) => pickedAction(row, value),
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined,
      RequestedOpen: () => WorkspacesMessage.OpenedMenu({ thread: row.thread }),
      RequestedClose: () => WorkspacesMessage.ClosedMenu(),
    },
    view: (menu: MenuParts) =>
      h.span.children(
        menu
          .trigger({ element: h.button })
          .attr('type', 'button')
          .attr('data-action', 'menu')
          .attr('aria-label', `More actions for ${name}`)
          .class(classes(buttonClasses.iconSm, phoneTargets))
          .ref(menuRef(row.thread))
          .children(h.span.attr('aria-hidden', 'true').class(iconMasks.dots)),
        menu.positioner(h.div.class(headerChip.positioner)).children(
          menu
            .popup(h.div.class(headerChip.popup))
            .attr('data-menu-items', open ? '' : undefined)
            .attr('aria-label', `Actions for ${name}`)
            .children(
              ...rowActions.map(action =>
                menu
                  .item({ element: h.div, value: action.value })
                  .attr('data-action', action.value)
                  .attr('data-tip', action.value === 'copy-path' ? row.path : undefined)
                  .class(classes(headerChip.entry, action.value === 'remove' && styles.menuDanger))
                  .children(action.label),
              ),
            ),
        ),
      ),
  })
})

const diffView = WorkspacesDef.fragment((h, model: WorkspacesModel) =>
  h.div
    .class(styles.detail)
    .children(
      model.patch.trim() === ''
        ? h.p.class(settingsNote).children('No change against the base.')
        : h.pre.attr('data-diff', '').class(styles.patch).children(model.patch),
      model.truncated ? h.p.class(settingsNote).children('The patch was cut at a file boundary: open its Review to see the rest.') : [],
    ),
)

/** What a row holds against its base: pending revisions, then how far the base moved past it. */
const workView = WorkspacesDef.fragment((h, row: LandingRow) => {
  const base = baseName(row.base)
  const behind = row.behind === null ? `behind ${base}: unknown` : row.behind === 0 ? `on ${base}` : `${row.behind} behind ${base}`
  return h.div.class(styles.work).children(
    h.span
      .attr('data-pending', row.pending === null ? 'unknown' : String(row.pending))
      .attr('data-none', row.pending === 0 ? '' : undefined)
      .class(styles.pending)
      .children(
        row.pending === null
          ? 'Pending revisions: unknown'
          : row.pending === 0
            ? 'No pending revision'
            : TextKit.plural({ count: row.pending, one: 'pending revision' }),
      ),
    h.span
      .attr('data-behind', row.behind !== null && row.behind > 0 ? String(row.behind) : undefined)
      .class(styles.behind)
      .children(behind),
  )
})

/** One thread workspace: its thread (the link to it), what it holds, its state and why, then Land, Review and `⋯`. */
const rowView = WorkspacesDef.fragment((h, model: WorkspacesModel, row: LandingRow) => {
  const thread = row.thread
  const menuOpen = model.menu === thread
  const name = nameOf(row)
  const landable = row.state === 'ready' || row.state === 'stale'
  return h.li
    .key(thread)
    .class(styles.row)
    .attr('data-workspace', thread)
    .attr('data-state', row.state)
    .attr('data-menu', menuOpen ? 'true' : 'false')
    .children(
      h.div.class(styles.thread).children(
        h.div.class(styles.titleLine).children(
          h.button
            .attr('type', 'button')
            .attr('data-workspace-title', thread)
            .attr('data-tip', name)
            .attr('aria-label', `Open thread: ${name}`)
            .class(styles.title)
            .on('click', () => WorkspacesMessage.ClickedOpenThread({ thread }))
            .children(name),
        ),
        row.changedAt === null
          ? []
          : h.p
              .attr('data-workspace-meta', thread)
              .class(styles.meta)
              .children(`Changed ${TextKit.age({ now: model.now, at: row.changedAt, style: 'detail' })}`),
      ),
      workView(h, row),
      h.div
        .class(styles.state)
        .children(
          h.span.attr('data-workspace-state', row.state).class(styles.stateLabel).children(dot(h, row.state), stateLabels[row.state]),
          row.reason === '' ? [] : h.p.attr('data-workspace-reason', thread).class(styles.reason).children(row.reason),
        ),
      h.div.class(styles.actions).children(
        landable
          ? Button(h, {
              props: { type: 'button', disabled: model.busy },
              onPress: WorkspacesMessage.ClickedLand({ thread, base: row.base, pending: row.pending }),
            })
              .attr('data-action', 'land')
              .attr('data-primary', row.state === 'ready' ? 'true' : undefined)
              .class(classes(row.state === 'ready' ? buttonClasses.secondarySm : buttonClasses.ghostSm, phoneTargets))
              .children(row.state === 'ready' ? 'Land' : 'Land anyway')
          : [],
        row.pending === 0 || row.pending === null
          ? []
          : Button(h, { props: { type: 'button' }, onPress: WorkspacesMessage.ClickedReview({ thread }) })
              .attr('data-action', 'review')
              .class(classes(buttonClasses.ghostSm, phoneTargets))
              .children('Review'),
        rowMenu(h, row, menuOpen),
      ),
      model.diffOf === thread ? diffView(h, model) : [],
    )
})

/** One project: the disclosure with its counts, its Land all ready, then its table — folded per panel. */
const projectView = WorkspacesDef.fragment((h, model: WorkspacesModel, project: LandingProject) => {
  const rows = shown(model, project)
  const open = !model.folded.includes(project.project)
  const ready = project.counts.ready
  return h.section
    .key(project.project)
    .attr('data-project', project.project)
    .attr('aria-label', project.name)
    .class(styles.project)
    .children(
      h.div.class(styles.projectHead).children(
        h.div.class(styles.projectLine).children(
          h.button
            .attr('type', 'button')
            .attr('data-action', 'toggle-project')
            .attr('aria-expanded', open ? 'true' : 'false')
            .attr('aria-label', `${open ? 'Fold' : 'Unfold'} ${project.name}`)
            .class(styles.toggle)
            .on('click', () => WorkspacesMessage.ToggledProject({ project: project.project }))
            .children(h.span.attr('aria-hidden', 'true').class(classes(iconMasks.chevronDown, styles.chevron))),
          // A name too long for the line reads whole in place: its tip on a pointer's rest, a press on a phone.
          h.h2.class(classes(styles.projectName, stackText)).attrs(stackReadable(project.name)).children(project.name),
        ),
        countsView(h, model, project),
        h.div.class(styles.projectActions).children(
          switchControl(h, {
            id: `workspaces-auto-${project.name}`,
            label: 'Land each thread when it is ready',
            checked: project.autoLand,
            onToggle: WorkspacesMessage.ToggledAutoLand({ project: project.project, enabled: !project.autoLand }),
            disabled: model.busy,
            showLabel: true,
            labelAfter: true,
          }).attr('data-action', 'auto-land'),
          ready === 0
            ? []
            : Button(h, { props: { type: 'button', disabled: model.busy }, onPress: WorkspacesMessage.ClickedLandAll({ project: project.project }) })
                .attr('data-action', 'land-all')
                .class(classes(buttonClasses.primarySm, phoneTargets))
                .children(`Land all ready (${ready})`),
        ),
      ),
      open
        ? h.ul
            .attr('data-project-rows', project.project)
            .class(panelClasses.list)
            .children(...rows.map(row => rowView(h, model, row)))
        : [],
    )
})

/** The filters across every project: a zero-count filter takes no seat, All and the picked one always do (DSH A2 #38). */
const filtersView = WorkspacesDef.fragment((h, model: WorkspacesModel) => {
  const options = filterOrder
    .map(filter => ({ value: filter.value, count: total(model.projects, filter.count), label: filter.label }))
    .filter(option => option.count > 0 || option.value === model.filter)
    .map(option => ({ value: option.value, label: `${option.label} ${option.count}` }))
  return h.div
    .attr('id', 'workspaces-filters')
    .class(panelClasses.toolbar)
    .children(
      PanelParts.segmented(h, {
        label: 'Filter workspaces by state',
        value: model.filter,
        marker: 'data-filter',
        options: [...options, { value: '', label: `All ${rowCount(model.projects)}` }],
        onPick: state => WorkspacesMessage.PickedFilter({ state }),
      }),
      Button(h, { props: { type: 'button', disabled: model.busy }, onPress: WorkspacesMessage.ClickedRefresh() })
        .attr('data-action', 'refresh')
        .attr('aria-label', 'Refresh')
        .attr('data-tip', 'Refresh')
        .class(classes(buttonClasses.iconSm, phoneTargets, styles.refresh))
        .children(h.span.attr('aria-hidden', 'true').class(iconMasks.refresh)),
    )
})

const emptyView = WorkspacesDef.fragment((h, model: WorkspacesModel) => {
  if (model.reading) return PanelParts.loading(h, { label: 'Reading the workspaces…', marker: 'data-workspaces-reading' })
  if (model.error !== '') return []
  return h.div.attr('id', 'workspaces-empty').children(
    PanelParts.empty(h, {
      icon: iconMasks.folder,
      title: 'No thread workspace yet',
      text: 'The command palette’s “Workspaces: Create” makes one for a thread; from a terminal, notre workspaces create does the same.',
    }),
  )
})

const boardView = WorkspacesDef.fragment((h, model: WorkspacesModel) => {
  const visible = model.projects.filter(project => shown(model, project).length > 0)
  const filterName = filterOrder.find(filter => filter.value === model.filter)?.label ?? ''
  return h.div
    .attr('id', 'workspaces-board')
    .class(styles.board)
    .children(
      filtersView(h, model),
      model.activity === 'unknown'
        ? h.p
            .attr('id', 'workspaces-activity')
            .class(panelClasses.note)
            .children('Which threads are working is unknown here: a working thread can read as Ready.')
        : [],
      visible.length === 0
        ? PanelParts.empty(h, {
            icon: iconMasks.folder,
            title: `No workspace is ${filterName.toLowerCase()}`,
            action: { label: 'Show all', onPress: WorkspacesMessage.PickedFilter({ state: '' }) },
            marker: 'data-workspaces-filter-empty',
          })
        : visible.map(project => projectView(h, model, project)),
    )
})

const confirmLand = (row: LandingRow | undefined, base: string, pending: number | null) =>
  AskConfirm.make({
    title: `Land ${pending === null ? 'the work' : TextKit.plural({ count: pending, one: 'revision' })} on ${baseName(base)}?`,
    body: `${row === undefined ? '' : `“${nameOf(row)}”: `}it is queued for ${baseName(base)}: rebased, checked, then landed.`,
    confirmLabel: row?.state === 'stale' ? 'Land anyway' : 'Land',
    danger: false,
  })

export const WorkspacesNoDeps = WorkspacesDef.make({
  init: $ =>
    $.set({
      projects: [],
      activity: 'known',
      now: 0,
      filter: '',
      folded: [],
      diffOf: '',
      patch: '',
      truncated: false,
      pending: null,
      menu: '',
      why: '',
      notice: '',
      error: '',
      reading: true,
      busy: false,
    }).run(
      workspacesUrl.load(values => WorkspacesMessage.ReadUrl(values)),
      LoadBoard.make(),
    ),
  update: {
    Loaded: ($, { projects, activity, now }) => $.evolve({ projects, activity, now, reading: false, busy: false, error: '' }),
    ReadUrl: ($, { state, folded }) => $.evolve({ filter: filterOf(state), folded }),
    PickedFilter: ($, { state }) => $.evolve({ filter: filterOf(state), menu: '' }).run(workspacesUrl.save({ state: filterOf(state) })),
    ToggledProject: ($, { project }) => {
      const folded = $.model.folded.includes(project) ? $.model.folded.filter(each => each !== project) : [...$.model.folded, project]
      return $.evolve({ folded }).run(workspacesUrl.save({ folded }))
    },
    ToggledSpareWhy: ($, { project }) => $.evolve({ why: $.model.why === project ? '' : project }),
    ClickedRefresh: $ => $.evolve({ error: '' }).run(LoadBoard.make()),
    ClickedLand: ($, { thread, base, pending }) =>
      $.evolve({ pending: { action: 'land', target: thread }, menu: '', notice: '' }).run(confirmLand(findRow($.model, thread), base, pending)),
    ClickedLandAll: ($, { project }) => {
      const name = $.model.projects.find(each => each.project === project)?.name ?? project
      return $.evolve({ menu: '', notice: '' }).run(PlanLandAll.make({ project, name }))
    },
    ToggledAutoLand: ($, { project, enabled }) =>
      $.evolve({
        projects: $.model.projects.map(each => (each.project === project ? { ...each, autoLand: enabled } : each)),
        notice: '',
      }).run(SetAutoLand.make({ project, enabled })),
    Planned: ($, { project, name, outcomes }) =>
      outcomes.length === 0
        ? $.evolve({ notice: `Nothing in ${name} is ready to land any more.` }).run(LoadBoard.make())
        : $.evolve({ pending: { action: 'land-all', target: project } }).run(
            AskConfirm.make({
              title: `Land ${TextKit.plural({ count: outcomes.length, one: 'ready workspace' })} of ${name}?`,
              body: `${outcomes.map(outcome => (outcome.title === '' ? outcome.thread : outcome.title)).join(' · ')}. Each one is queued for landing; a thread the queue refuses is reported, and the rest still queue.`,
              confirmLabel: `Land ${outcomes.length}`,
              danger: false,
            }),
          ),
    LandedAll: ($, { outcomes }) =>
      $.evolve({
        busy: false,
        notice: landedAllNotice(outcomes),
        error: outcomes.some(outcome => outcome.outcome !== 'queued') ? 'Some workspaces were not queued: each one says why below.' : '',
      }).run(LoadBoard.make()),
    ClickedOpenThread: ($, { thread }) => $.evolve({ menu: '' }).emit(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: thread } })),
    ClickedReview: ($, { thread }) => $.evolve({ menu: '' }).emit(IslandEvents.OpenPanel({ kind: 'review', params: { threadId: thread } })),
    LoadedDiff: ($, { thread, patch, truncated }) => $.evolve({ diffOf: thread, patch, truncated }),
    ClickedDiff: ($, { thread }) =>
      $.model.diffOf === thread
        ? $.evolve({ diffOf: '', patch: '', truncated: false, menu: '' })
        : $.evolve({ diffOf: thread, patch: '', truncated: false, menu: '' }).run(LoadDiff.make({ thread })),
    ClickedRemove: ($, { thread, path }) =>
      $.evolve({ pending: { action: 'remove', target: thread }, menu: '', notice: '' }).run(
        AskConfirm.make({
          title: `Remove ${path}?`,
          body: 'Its directory is deleted; a workspace that still holds work that has not landed refuses to go.',
          confirmLabel: 'Remove',
          danger: true,
        }),
      ),
    OpenedMenu: ($, { thread }) => $.evolve({ menu: thread }),
    ClosedMenu: $ => ($.model.menu === '' ? $.evolve({}) : $.evolve({ menu: '' }).run(returnFocus($.model.menu))),
    ClickedCopyPath: ($, { path }) => $.evolve({ menu: '' }).run(CopyPath.make({ path })),
    Copied: ($, { message }) => $.evolve({ notice: message }),
    Cancelled: $ => $.evolve({ pending: null }),
    Confirmed: $ => {
      const pending = $.model.pending
      if (pending === null) return $.evolve({})
      const write =
        pending.action === 'land'
          ? Land.make({ thread: pending.target })
          : pending.action === 'land-all'
            ? LandAll.make({ project: pending.target })
            : Remove.make({ thread: pending.target })
      return $.evolve({ pending: null, busy: true, error: '' }).run(write)
    },
    Queued: ($, { status }) => $.evolve({ busy: false, error: '', notice: queuedNotice(status) }).run(LoadBoard.make()),
    Removed: ($, { name }) => $.evolve({ busy: false, notice: `Removed ${name}.` }).run(LoadBoard.make()),
    Failed: ($, { message }) => $.evolve({ busy: false, reading: false, error: message }),
  },
  subscriptions: () => [Subscription.make('workspacesUrl', workspacesUrl.changes.pipe(Stream.map(values => WorkspacesMessage.ReadUrl(values))))],
  view: (h, model) =>
    h.section
      .attr('id', 'workspaces-panel')
      .attr('data-panel-page', '')
      .attr('aria-busy', String(model.busy || model.reading))
      .class(panelClasses.page)
      .children(
        PanelParts.header(h, {
          title: 'Workspaces',
          count: model.reading || model.error !== '' ? undefined : rowCount(model.projects),
        }),
        model.error === ''
          ? h.p.attr('id', 'workspaces-error')
          : PanelParts.error(h, {
              message: model.error,
              id: 'workspaces-error',
              recovery: 'Read the board again; a write that failed says what to do in its message.',
              action: { label: 'Retry', onPress: WorkspacesMessage.ClickedRefresh() },
            }),
        model.notice === '' ? [] : h.p.attr('id', 'workspaces-notice').attr('role', 'status').class(panelClasses.notice).children(model.notice),
        model.projects.length === 0 ? emptyView(h, model) : boardView(h, model),
      ),
})

/** The landing board on Effect UI: its Commands read, land and remove through the page's connection. */
const component = WorkspacesNoDeps.pipe(
  Component.provide([
    LoadBoard.layer,
    LoadDiff.layer,
    Land.layer,
    PlanLandAll.layer,
    SetAutoLand.layer,
    LandAll.layer,
    Remove.layer,
    CopyPath.layer,
    AskConfirm.layer.pipe(Layer.provide(PageDialog.layer)),
  ]),
)

export default { component, events: IslandEvents } satisfies IslandModule
