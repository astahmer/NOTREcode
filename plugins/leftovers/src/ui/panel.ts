import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { Intent, KernelClient } from '@notrecode/web-plugin/client'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { classes, inlineError, phoneTargets, settingsNote } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { PanelParts, panelClasses } from '@notrecode/web-plugin/panel'
import { SelectField } from '@notrecode/web-plugin/select-field'
import { PanelUrl, type PanelUrlValues } from '@notrecode/web-plugin/url-state'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { Clock, Effect, Option, Schema, Stream } from 'effect'
import {
  ActionResult,
  type HeldCommit,
  type LandedState,
  KindReport,
  Leftover,
  LeftoverAction,
  LeftoverDetail,
  LeftoverPreview,
  OverBudget,
  type PreviewItem,
  leftoversAbandon,
  leftoversInspect,
  leftoversLand,
  leftoversList,
  leftoversPreview,
  leftoversRemove,
  leftoversRescue,
} from '../contracts.ts'
import { CleanupPlan } from '../plan.ts'
import { type LeftoverReason, reasonLabels, Reasons } from '../reason.ts'

/**
 * The Leftovers panel (owner round 84; `plugins/leftovers/README.md`): one table over every abandoned
 * copy, grouped by the reason it needs a decision or by kind, the work each holds as rows on demand, a size cell fed by
 * the Storage panel's seam, per-row Land / Abandon / Save / Remove receipts, bulk selection and a keyboard path.
 *
 * The view is thin (golden rule 12): what it shows is `leftovers.list`'s answer, the expansion is `leftovers.inspect`'s,
 * and every write is `leftovers.land`, `.abandon`, `.rescue` or `.remove` behind the receipt `leftovers.preview` built —
 * the same receipt's token is what the write takes back, so a receipt can never act on a world that moved. Grouping,
 * sorting, the reason filter, the search and the selection live in the address bar (`PanelUrl`), so a link to "safe copies
 * under this project" works and a second panel keeps its own.
 */

const groups = ['reason', 'kind', 'project'] as const
const sorts = ['size', 'age', 'name'] as const
const reasons = ['', 'unlanded', 'in-use', 'ignored-files', 'pictures', 'unreadable', 'safe'] as const

/** A link's value that names no option reads as the default, never as an error (the address bar is not a form). */
const oneOf = <A extends string>(allowed: ReadonlyArray<A>, value: string, fallback: A): A => allowed.find(option => option === value) ?? fallback

export const url = PanelUrl.make({
  plugin: 'leftovers',
  fields: {
    group: Schema.String,
    sort: Schema.String,
    reason: Schema.String,
    kind: Schema.String,
    q: Schema.String,
    path: Schema.String,
    thread: Schema.String,
    selected: PanelUrl.list,
    collapsed: PanelUrl.list,
  },
  defaults: { group: 'reason', sort: 'size', reason: '', kind: '', q: '', path: '', thread: '', selected: [], collapsed: [] },
})

const PanelState = {
  group: Schema.String,
  sort: Schema.String,
  reason: Schema.String,
  kind: Schema.String,
  q: Schema.String,
  path: Schema.String,
  thread: Schema.String,
  selected: Schema.Array(Schema.String),
  collapsed: Schema.Array(Schema.String),
}

export const PanelMessage = UiSchema.TaggedEnum({
  Loaded: {
    items: Schema.Array(Leftover),
    kinds: Schema.Array(KindReport),
    overBudget: Schema.Array(OverBudget),
    asOf: Schema.Number,
    cached: Schema.Boolean,
    now: Schema.Number,
    /** The title of the thread the list is narrowed to, when there is one and it could be read. */
    title: Schema.optionalKey(Schema.NullOr(Schema.String)),
  },
  Failed: { message: Schema.String },
  /** The panel is mounted and knows what it shows: the address bar's values, else the ones it was opened with. */
  Opened: PanelState,
  ReadUrl: PanelState,
  LoadedDetail: { id: Schema.String, detail: Schema.NullOr(LeftoverDetail) },
  Previewed: { receipt: LeftoverPreview },
  Ran: { results: Schema.Array(ActionResult), freedBytes: Schema.optionalKey(Schema.Int) },
  PickedGroup: { value: Schema.String },
  PickedSort: { value: Schema.String },
  PickedReason: { value: Schema.String },
  Typed: { value: Schema.String },
  ToggledSelect: { id: Schema.String },
  SelectGroup: { ids: Schema.Array(Schema.String) },
  ClearedSelection: {},
  /** Folds or unfolds one section by its group key. */
  ToggledSection: { key: Schema.String },
  ToggledExpand: { id: Schema.String },
  /** Lists every ignored file of this copy, or (`''`) only the first few again. */
  ShowedAllFiles: { id: Schema.String },
  Asked: { action: LeftoverAction },
  /** A row's own verb, or a section's bulk one: the preview for exactly these copies, whatever else is selected. */
  AskedFor: { action: LeftoverAction, ids: Schema.Array(Schema.String) },
  Confirmed: {},
  ClosedReceipt: {},
  Refreshed: {},
  Copied: { text: Schema.String },
  CopiedDone: {},
  /** Leaves one thread's clean-up for the whole installation. */
  ClearedThread: {},
  /** The address bar no longer names the thread: the layout may forget it too, so a reload stays on all of them. */
  LeftThread: {},
  Key: { key: Schema.String, editable: Schema.Boolean },
})

/** The filter every call of one panel shares: what it previews and removes is what it lists. */
const ofThread = (thread: string): { readonly thread?: string } => (thread === '' ? {} : { thread })

export class CopyPath extends Command.Service<CopyPath>()('leftovers/CopyPath', {
  args: { text: Schema.String },
  success: PanelMessage,
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ text }: { readonly text: string }) => Effect.map(copyText(text), () => PanelMessage.CopiedDone())))
}

const OpenedWith = Schema.Struct({ path: Schema.optionalKey(Schema.String), thread: Schema.optionalKey(Schema.String) })

/**
 * What the panel opens on: a thread's Clean-up card names its thread and Storage names a folder as params, which the
 * address bar then carries, so a copied link opens the same view. A value the address bar already names wins.
 */
export class OpenLeftovers extends Command.Service<OpenLeftovers>()('leftovers/Open', {
  args: {},
  success: PanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const asked = Option.getOrElse(Schema.decodeUnknownOption(OpenedWith)(yield* IslandParams), (): typeof OpenedWith.Type => ({}))

      return () =>
        Effect.gen(function* () {
          const carried = yield* url.open
          const opened = {
            path: carried.path === '' ? (asked.path ?? '') : carried.path,
            thread: carried.thread === '' ? (asked.thread ?? '') : carried.thread,
          }
          if (opened.path !== carried.path || opened.thread !== carried.thread) yield* url.write(opened)

          return PanelMessage.Opened({ ...carried, ...opened })
        })
    }),
  )
}

/** Takes the thread out of the address bar before the layout forgets it: the panel mounts again on that second step. */
export class LeaveThread extends Command.Service<LeaveThread>()('leftovers/LeaveThread', {
  args: {},
  success: PanelMessage,
}) {
  static readonly layer = this.toLayer(Effect.succeed(() => Effect.as(url.write({ thread: '', selected: [] }), PanelMessage.LeftThread())))
}

export class LoadLeftovers extends Command.Service<LoadLeftovers>()('leftovers/Load', {
  args: { refresh: Schema.Boolean, thread: Schema.String },
  success: PanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ refresh, thread }: { readonly refresh: boolean; readonly thread: string }) =>
        Effect.gen(function* () {
          const answer = yield* client.invoke(leftoversList, { refresh, ...ofThread(thread) })
          const now = yield* Clock.currentTimeMillis

          return PanelMessage.Loaded({
            items: [...answer.items],
            kinds: [...answer.kinds],
            overBudget: [...answer.overBudget],
            asOf: answer.asOf,
            cached: answer.cached,
            now,
            title: answer.plan?.title ?? null,
          })
        }).pipe(
          Effect.match({
            onSuccess: message => message,
            onFailure: error => PanelMessage.Failed({ message: `Leftovers could not be read (${describeError(error)}).` }),
          }),
        )
    }),
  )
}

export class InspectLeftovers extends Command.Service<InspectLeftovers>()('leftovers/Inspect', {
  args: { id: Schema.String, thread: Schema.String },
  success: PanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id, thread }: { readonly id: string; readonly thread: string }) =>
        client.invoke(leftoversInspect, { ids: [id], ...ofThread(thread) }).pipe(
          Effect.match({
            onSuccess: ({ details }) => PanelMessage.LoadedDetail({ id, detail: details[0] ?? null }),
            onFailure: error => PanelMessage.Failed({ message: `What it holds could not be read (${describeError(error)}).` }),
          }),
        )
    }),
  )
}

export class PreviewLeftovers extends Command.Service<PreviewLeftovers>()('leftovers/Preview', {
  args: { action: LeftoverAction, ids: Schema.Array(Schema.String), thread: Schema.String },
  success: PanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ action, ids, thread }: { readonly action: LeftoverAction; readonly ids: ReadonlyArray<string>; readonly thread: string }) =>
        client.invoke(leftoversPreview, { action, ids: [...ids], ...ofThread(thread) }).pipe(
          Effect.match({
            onSuccess: receipt => PanelMessage.Previewed({ receipt }),
            onFailure: error => PanelMessage.Failed({ message: `The preview could not be built (${describeError(error)}).` }),
          }),
        )
    }),
  )
}

/** The one call a receipt's primary makes: its action, its ids, its token, `confirm: true`. */
export class RunLeftovers extends Command.Service<RunLeftovers>()('leftovers/Run', {
  args: { action: LeftoverAction, ids: Schema.Array(Schema.String), token: Schema.String, thread: Schema.String },
  success: PanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({
        action,
        ids,
        token,
        thread,
      }: {
        readonly action: LeftoverAction
        readonly ids: ReadonlyArray<string>
        readonly token: string
        readonly thread: string
      }) =>
        Effect.gen(function* () {
          const confirm = true
          // One confirmed preview is one intent: pressing it twice, or a retry after a lost answer, acts once.
          const idempotencyKey = Intent.of(action, token === '' ? ids.join(',') : token)
          const asResults = (
            outcomes: ReadonlyArray<{ readonly id: string; readonly removed: boolean; readonly message: string }>,
          ): ReadonlyArray<ActionResult> => outcomes.map(outcome => ({ id: outcome.id, done: outcome.removed, message: outcome.message }))
          switch (action) {
            case 'remove': {
              const removed = yield* client.invoke(leftoversRemove, { ids: [...ids], ...ofThread(thread), confirm, expectedToken: token, idempotencyKey })
              return { results: asResults(removed.outcomes), freedBytes: removed.freedBytes }
            }
            case 'land':
              return yield* client
                .invoke(leftoversLand, { ids: [...ids], ...ofThread(thread), confirm, expectedToken: token, idempotencyKey })
                .pipe(Effect.map(({ results }) => ({ results, freedBytes: undefined })))
            case 'abandon':
              return yield* client
                .invoke(leftoversAbandon, { ids: [...ids], ...ofThread(thread), confirm, expectedToken: token, idempotencyKey })
                .pipe(Effect.map(({ results }) => ({ results, freedBytes: undefined })))
            case 'rescue':
              return yield* client
                .invoke(leftoversRescue, { ids: [...ids], ...ofThread(thread), confirm, expectedToken: token })
                .pipe(Effect.map(({ results }) => ({ results, freedBytes: undefined })))
          }
        }).pipe(
          Effect.match({
            onSuccess: ran =>
              PanelMessage.Ran(ran.freedBytes === undefined ? { results: [...ran.results] } : { results: [...ran.results], freedBytes: ran.freedBytes }),
            onFailure: error => PanelMessage.Failed({ message: `That could not be done (${describeError(error)}).` }),
          }),
        )
    }),
  )
}

// The layout is GitHub's branches page (plugins/leftovers/README.md): a full-width search, one
// segmented filter, then one bordered card per section with its own column header, one line per copy, and the row's one
// verb beside `⋯`. The columns below are the card's; under `paneTable` each row folds to two lines.
const rowColumns = '20px minmax(0, 1fr) 6rem 9rem 5.5rem 8.5rem'
/** A thread's few rows: what happens to each comes first, as in its card; no box to tick, no size nobody measured. */
const fewColumns = '6.5rem minmax(0, 1fr) 8.5rem'

const styles = {
  board: css.class({ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, paddingBottom: 6 }),
  summary: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'baseline',
    margin: 0,
    marginTop: -1.5,
    whiteSpace: 'pre-wrap',
    color: 'fg-muted',
    fontSize: 'sm',
    fontVariantNumeric: 'tabular-nums',
  }),
  sep: css.class({ color: 'fg-subtle' }),
  asOf: css.class({ paneNarrow: { display: 'none' }, phone: { display: 'none' } }),
  search: css.class({
    boxSizing: 'border-box',
    width: '100%',
    minWidth: 0,
    height: '32px',
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'field-edge',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    _placeholder: { color: 'fg-subtle' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-1px' },
    phone: { height: '44px', fontSize: 'base' },
  }),
  filters: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minWidth: 0,
    flexWrap: 'wrap',
    // A phone keeps the filter on one line and scrolls it, so the sections start one row lower, not four.
  }),
  segmented: css.class({ flex: '0 1 auto', minWidth: 0, paneNarrow: { display: 'none' }, phone: { display: 'none' } }),
  phoneOnly: css.class({ display: 'none', paneNarrow: { display: 'contents' }, phone: { display: 'contents' } }),
  view: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    marginInlineStart: 'auto',
    flex: 'none',
    paneNarrow: { marginInlineStart: 0 },
    phone: { marginInlineStart: 0 },
  }),
  section: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75, minWidth: 0 }),
  sectionHead: css.class({ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0, minHeight: '24px' }),
  sectionTitle: css.class({ margin: 0, fontSize: 'md', fontWeight: 'semibold', color: 'fg' }),
  // Linear's group header: the whole title is the fold, its chevron turns, the count stays beside it.
  sectionToggle: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.75,
    minWidth: 0,
    minHeight: '28px',
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    color: 'inherit',
    font: 'inherit',
    cursor: 'pointer',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px', borderRadius: 'sm' },
    phone: { minHeight: '44px' },
  }),
  sectionMeta: css.class({ color: 'fg-subtle', fontSize: 'sm', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }),
  sectionAction: css.class({ marginInlineStart: 'auto' }),
  card: css.class({
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    overflow: 'hidden',
  }),
  headRow: css.class({
    display: 'grid',
    alignItems: 'center',
    columnGap: 1.5,
    paddingInline: 2,
    height: '32px',
    marginBottom: -1,
    backgroundColor: 'bg-muted',
    color: 'fg-muted',
    fontSize: 'xs',
    fontWeight: 'medium',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    paneTable: { display: 'none' },
    phone: { display: 'none' },
  }),
  end: css.class({ textAlign: 'right' }),
  /** The rows of one short clean-up lose the columns that would stand empty. */
  few: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
  }),
  /** The columns of the long table, and of a thread's few rows: the header and the rows take the same one. */
  wideGrid: css.class({
    gridTemplateColumns: rowColumns,
    paneTable: { gridTemplateColumns: '28px minmax(0, 1fr) auto', gridTemplateAreas: '"check name actions" "check facts facts"' },
    phone: { gridTemplateColumns: '28px minmax(0, 1fr) auto', gridTemplateAreas: '"check name actions" "check facts facts"' },
  }),
  fewGrid: css.class({
    gridTemplateColumns: fewColumns,
    // A narrow row stacks: the name and its reason across the whole width, then what happens to it beside its button.
    paneTable: { gridTemplateColumns: 'minmax(0, 1fr) auto', gridTemplateAreas: '"name name" "verb actions"' },
    phone: { gridTemplateColumns: 'minmax(0, 1fr) auto', gridTemplateAreas: '"name name" "verb actions"' },
  }),
  row: css.class({
    boxSizing: 'border-box',
    display: 'grid',
    alignItems: 'center',
    columnGap: 1.5,
    minHeight: '44px',
    paddingBlock: 0.75,
    paddingInline: 2,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
    _hover: { backgroundColor: 'bg-hover' },
    '&[data-selected]': { backgroundColor: 'bg-muted' },
    // Two lines on a narrow pane: the box, the name and the verb; then what it holds, its size and its age.
    paneTable: {
      rowGap: 0.5,
      columnGap: 1,
      paddingInline: 1.5,
    },
    phone: {
      rowGap: 0.5,
      columnGap: 1,
      paddingInline: 1.5,
      minHeight: '64px',
    },
  }),
  checkCell: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    paneTable: { gridArea: 'check', alignSelf: 'stretch' },
    phone: { gridArea: 'check', alignSelf: 'stretch', minWidth: '28px', minHeight: '44px' },
  }),
  check: css.class({ width: '16px', height: '16px', margin: 0, cursor: 'pointer' }),
  name: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: 0.25,
    minWidth: 0,
    paneTable: { gridArea: 'name' },
    phone: { gridArea: 'name' },
  }),
  // GitHub's branch name: a quiet tinted label in the mono face, the one accent on the page, and the row's disclosure.
  /** A clean-up's rows carry titles a person wrote, not paths: plain words, not code. */
  plainName: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    minWidth: 0,
    maxWidth: '100%',
    padding: 0,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    fontFamily: 'inherit',
    fontSize: 'sm',
    fontWeight: 'medium',
    textAlign: 'start',
    cursor: 'pointer',
    phone: { minHeight: '44px' },
  }),
  chip: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    minWidth: 0,
    maxWidth: '100%',
    height: '22px',
    paddingInline: 0.75,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'accent-subtle',
    color: 'accent-ink',
    fontFamily: 'mono',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { textDecoration: 'underline' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
  }),
  chipText: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  /** The name of what a press deletes is read in full: on a narrow pane it wraps instead of ending in dots. */
  wholeText: css.class({
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    paneTable: { whiteSpace: 'normal', overflowWrap: 'anywhere' },
    phone: { whiteSpace: 'normal', overflowWrap: 'anywhere' },
  }),
  chevron: css.class({
    flex: 'none',
    fontSize: '3xs',
    transitionProperty: 'transform',
    transitionDuration: 'fast',
    transitionTimingFunction: 'out',
  }),
  chevronOpen: css.class({ transform: 'rotate(90deg)' }),
  nameLine: css.class({ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0, maxWidth: '100%' }),
  why: css.class({ minWidth: 0, color: 'fg-muted', fontSize: 'xs', overflowWrap: 'anywhere' }),
  where: css.class({
    maxWidth: '100%',
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: 'fg-muted',
    fontFamily: 'mono',
    fontSize: 'xs',
  }),
  copyIcon: css.class({ flex: 'none', paneTable: { display: 'none' }, phone: { display: 'none' } }),
  // On a desktop the facts are the row's own columns; on a narrow pane they are one muted line, the work first.
  facts: css.class({
    display: 'contents',
    paneTable: { gridArea: 'facts', display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 1.5, rowGap: 0.25, minWidth: 0 },
    phone: { gridArea: 'facts', display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 1.5, rowGap: 0.25, minWidth: 0 },
  }),
  updated: css.class({
    color: 'fg-muted',
    fontSize: 'sm',
    whiteSpace: 'nowrap',
    fontVariantNumeric: 'tabular-nums',
    paneTable: { order: 3, fontSize: 'xs' },
    phone: { order: 3, fontSize: 'xs' },
  }),
  holds: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.75,
    minWidth: 0,
    color: 'fg',
    fontSize: 'sm',
    whiteSpace: 'nowrap',
    fontVariantNumeric: 'tabular-nums',
    '&[data-reason="safe"]': { color: 'fg-subtle' },
    paneTable: { order: 1, fontSize: 'xs' },
    phone: { order: 1, fontSize: 'xs' },
  }),
  holdsText: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }),
  glyph: css.class({
    flex: 'none',
    width: '8px',
    height: '8px',
    borderRadius: 'round',
    backgroundColor: 'fg-subtle',
    '&[data-reason="unlanded"]': { backgroundColor: 'warning' },
    '&[data-reason="in-use"]': { backgroundColor: 'accent' },
    '&[data-reason="ignored-files"]': { backgroundColor: 'warning' },
    '&[data-reason="pictures"]': { backgroundColor: 'warning' },
    '&[data-reason="unreadable"]': { backgroundColor: 'danger' },
    '&[data-reason="safe"]': { backgroundColor: 'transparent', borderWidth: '1px', borderStyle: 'solid', borderColor: 'fg-subtle' },
  }),
  // The size and its bar under it, as GitHub draws ahead/behind: the largest copy in the list fills the track.
  size: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-end',
    gap: 0.5,
    minWidth: 0,
    fontSize: 'sm',
    fontVariantNumeric: 'tabular-nums',
    color: 'fg',
    whiteSpace: 'nowrap',
    paneTable: { order: 2, flexDirection: 'row', fontSize: 'xs', color: 'fg-muted' },
    phone: { order: 2, flexDirection: 'row', fontSize: 'xs', color: 'fg-muted' },
  }),
  unknown: css.class({ color: 'fg-subtle' }),
  track: css.class({
    display: 'block',
    width: '100%',
    height: '3px',
    borderRadius: 'full',
    backgroundColor: 'bg-muted',
    overflow: 'hidden',
    paneTable: { display: 'none' },
    phone: { display: 'none' },
  }),
  fill: css.class({ display: 'block', height: '100%', borderRadius: 'full', backgroundColor: 'fg-subtle', marginInlineStart: 'auto' }),
  actions: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 0.5,
    paneTable: { gridArea: 'actions' },
    phone: { gridArea: 'actions' },
  }),
  // The opened row's drawer, under it in the same card: inset to the name's column, on the page's own surface.
  detail: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    paddingBlock: 1,
    paddingRight: 2,
    paddingLeft: 6,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    backgroundColor: 'bg',
    paneTable: { paddingInline: 1.5 },
    phone: { paddingInline: 1.5 },
  }),
  block: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0 }),
  blockTitle: css.class({ margin: 0, marginBottom: 0.5, color: 'fg-muted', fontSize: 'xs', fontWeight: 'medium' }),
  // One held commit per line: the subject leads, the ids and facts follow muted; a narrow pane stacks them.
  itemHead: css.class({ color: 'fg-muted', fontSize: 'xs', paneTable: { display: 'none' }, phone: { display: 'none' } }),
  item: css.class({
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) 7rem 5rem 5rem 7rem',
    alignItems: 'baseline',
    columnGap: 2,
    paddingBlock: 0.75,
    fontSize: 'sm',
    fontVariantNumeric: 'tabular-nums',
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
    paneTable: { display: 'flex', flexWrap: 'wrap', columnGap: 1.5, rowGap: 0.25 },
    phone: { display: 'flex', flexWrap: 'wrap', columnGap: 1.5, rowGap: 0.25 },
  }),
  subject: css.class({
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: 'fg',
    paneTable: { flex: '1 1 100%' },
    phone: { flex: '1 1 100%' },
  }),
  muted: css.class({ color: 'fg-muted', fontSize: 'xs', whiteSpace: 'nowrap' }),
  mono: css.class({ fontFamily: 'mono', color: 'fg-muted', fontSize: 'xs', whiteSpace: 'nowrap' }),
  secret: css.class({ color: 'warning-ink', fontSize: 'xs', whiteSpace: 'nowrap' }),
  more: css.class({ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }),
  filesToggle: css.class({ alignSelf: 'flex-start', marginTop: 0.5 }),
  blocked: css.class({ margin: 0, color: 'danger-ink', fontSize: 'xs', overflowWrap: 'anywhere' }),
  note: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs', overflowWrap: 'anywhere' }),
  /** What a person reads right before the press that cannot be undone. */
  warning: css.class({ margin: 0, color: 'fg', fontSize: 'sm', overflowWrap: 'anywhere' }),
  warningLead: css.class({ color: 'danger-ink', fontWeight: 'semibold' }),
  kept: css.class({ color: 'warning-ink', fontSize: 'xs', fontWeight: 'medium', whiteSpace: 'nowrap' }),
  verb: css.class({ fontSize: 'sm', fontWeight: 'medium', whiteSpace: 'nowrap', paneTable: { gridArea: 'verb' }, phone: { gridArea: 'verb' } }),
  verbTone: css.class({
    color: 'fg',
    '&[data-tone="danger"]': { color: 'danger-ink' },
    '&[data-tone="warning"]': { color: 'warning-ink' },
  }),
  // The card's footer, GitHub's "View more branches": here the section's one bulk verb.
  foot: css.class({
    display: 'flex',
    justifyContent: 'center',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    paddingBlock: 0.5,
  }),
  bar: css.class({
    position: 'sticky',
    bottom: 0,
    zIndex: 2,
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 1,
    paddingBlock: 1,
    paddingInline: 2,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
  }),
  barText: css.class({ margin: 0, fontSize: 'sm', fontVariantNumeric: 'tabular-nums', color: 'fg' }),
  spacer: css.class({ marginInlineStart: 'auto' }),
  /** A key hint: a phone has no such key, and its round button covers that corner. */
  keyHint: css.class({ marginInlineStart: 'auto', phone: { display: 'none' } }),
  // The sheet hangs at the bottom of the page it decides about, in the pane's own scroll. It scrolls itself: a cap in
  // viewport units (a percentage resolves against the page, which is as tall as the list, so it capped nothing) and
  // `contain`, so the wheel and the keys that reach the sheet's end never move the list behind it. `data-scroll-lock`
  // on the sheet is what stops that pane from scrolling at all while the decision is open (the dock body's hook).
  receipt: css.class({
    position: 'sticky',
    bottom: 0,
    zIndex: 3,
    display: 'flex',
    flexDirection: 'column',
    gap: 1.5,
    maxHeight: 'min(60%, calc(100dvh - 120px))',
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    padding: 2,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
    phone: { maxHeight: 'min(80%, calc(100dvh - 96px))', padding: 1.5 },
  }),
  receiptHead: css.class({ display: 'flex', alignItems: 'baseline', gap: 1, flexWrap: 'wrap' }),
  receiptTitle: css.class({ margin: 0, fontSize: 'md', fontWeight: 'semibold' }),
  receiptList: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0 }),
  receiptName: css.class({ display: 'flex', alignItems: 'baseline', gap: 0.75, minWidth: 0 }),
  receiptRow: css.class({
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) 7rem minmax(0, 1.4fr)',
    columnGap: 1.5,
    alignItems: 'baseline',
    fontSize: 'xs',
    paddingBlock: 0.5,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
    paneTable: { gridTemplateColumns: 'minmax(0, 1fr)', rowGap: 0.25 },
    phone: { gridTemplateColumns: 'minmax(0, 1fr)', rowGap: 0.25 },
  }),
  receiptFoot: css.class({ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }),
  danger: css.class({ color: 'danger-ink' }),
  wraps: css.class({ overflowWrap: 'anywhere' }),
  /** The loading rows share the loaded table's columns, so data landing never resizes the box around them. */
  skeletonRow: css.class({
    boxSizing: 'border-box',
    display: 'grid',
    gridTemplateColumns: rowColumns,
    alignItems: 'center',
    columnGap: 1.5,
    minHeight: '44px',
    paddingInline: 2,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
    paneTable: { gridTemplateColumns: '20px minmax(0, 1fr) 5rem' },
    phone: { gridTemplateColumns: '20px minmax(0, 1fr) 5rem' },
  }),
  skeletonBar: css.class({ height: '12px', borderRadius: 'xs', backgroundColor: 'bg-muted', animation: 'pulse 1.6s ease-in-out infinite' }),
  skeletonShort: css.class({ width: '40%' }),
  skeletonMid: css.class({ width: '65%' }),
  skeletonWide: css.class({ paneTable: { display: 'none' }, phone: { display: 'none' } }),
}

const groupLabels = { reason: 'Reason', kind: 'Kind', project: 'Project' } as const
const sortLabels = { size: 'Size', age: 'Age', name: 'Name' } as const

const PanelModel = Schema.Struct({
  items: Schema.Array(Leftover),
  kinds: Schema.Array(KindReport),
  overBudget: Schema.Array(OverBudget),
  asOf: Schema.Number,
  cached: Schema.Boolean,
  now: Schema.Number,
  loaded: Schema.Boolean,
  busy: Schema.Boolean,
  error: Schema.String,
  notice: Schema.String,
  group: Schema.String,
  sort: Schema.String,
  reason: Schema.String,
  kind: Schema.String,
  q: Schema.String,
  path: Schema.String,
  /** The thread whose clean-up this panel shows; empty shows the whole installation. */
  thread: Schema.String,
  /** That thread's title; null while it is read, or when nobody could read it. */
  threadTitle: Schema.NullOr(Schema.String),
  selected: Schema.Array(Schema.String),
  /** The sections folded to their header, by group key. */
  collapsed: Schema.Array(Schema.String),
  expanded: Schema.String,
  /** The copy whose ignored files are all listed; the others show the first few. */
  allFiles: Schema.String,
  /** What each opened row answered; `null` means its owner listed nothing it could read. */
  details: Schema.Record(Schema.String, Schema.NullOr(LeftoverDetail)),
  receipt: Schema.NullOr(LeftoverPreview),
  results: Schema.Array(ActionResult),
})

const PanelDef = Html.component({ name: 'LeftoversPanel', model: PanelModel, message: PanelMessage, events: IslandEvents })

/** The rows the filters keep: the reason chip narrows, the search reads name, path, project, kind and detail. */
const visible = (model: typeof PanelModel.Type): ReadonlyArray<Leftover> => {
  const words = model.q
    .trim()
    .toLowerCase()
    .split(/\s+/u)
    .filter(word => word !== '')
  return model.items.filter(item => {
    const reasons = Reasons.of(item)
    if (!matchesReason(model.reason, reasons)) return false
    if (model.kind !== '' && item.kind !== model.kind) return false
    if (model.path !== '' && item.path !== model.path && item.id !== model.path) return false
    if (words.length === 0) return true
    const haystack = `${item.title} ${item.path ?? ''} ${item.project ?? ''} ${item.kind} ${item.detail}`.toLowerCase()
    return words.every(word => haystack.includes(word))
  })
}

interface RowGroup {
  readonly key: string
  readonly label: string
  readonly items: ReadonlyArray<Leftover>
}

/** The sections in reading order: what a thread's clean-up does (kept first, then the order it runs in), then the reasons of any other row. */
const reasonGroupOrder = ['keep', 'turn-off', 'run', 'stop', 'delete', 'unlanded', 'in-use', 'ignored-files', 'pictures', 'unreadable', 'safe'] as const

const groupsOf = (model: typeof PanelModel.Type, items: ReadonlyArray<Leftover>): ReadonlyArray<RowGroup> => {
  const map = new Map<string, Array<Leftover>>()
  for (const item of items) {
    const key = groupKeyOf(model.group, item)
    map.set(key, [...(map.get(key) ?? []), item])
  }
  const keys = model.group === 'reason' ? reasonGroupOrder.filter(key => map.has(key)) : [...map.keys()].sort()
  return keys.map(key => ({
    key,
    label: model.group === 'reason' ? (sectionLabels.get(key) ?? labelOfReason(key) ?? key) : model.group === 'kind' ? (kindLabels.get(key) ?? key) : key,
    items: map.get(key) ?? [],
  }))
}

const sorted = (model: typeof PanelModel.Type, items: ReadonlyArray<Leftover>): ReadonlyArray<Leftover> => {
  const rows = [...items]
  if (model.sort === 'size') return rows.sort((left, right) => (right.sizeBytes ?? -1) - (left.sizeBytes ?? -1))
  if (model.sort === 'age') return rows.sort((left, right) => (left.since ?? Number.MAX_SAFE_INTEGER) - (right.since ?? Number.MAX_SAFE_INTEGER))
  return rows.sort((left, right) => left.title.localeCompare(right.title))
}

const bytes = (value: number | null | undefined): string => (value === null || value === undefined ? '?' : TextKit.bytes(value))

const ageOf = (model: typeof PanelModel.Type, since: number | null | undefined, style: 'row' | 'detail' = 'detail'): string =>
  since === null || since === undefined ? '—' : TextKit.age({ now: model.now, at: since, style })

const totalOf = (items: ReadonlyArray<Leftover>): number | null => {
  const known = items.filter(item => (item.sizeBytes ?? null) !== null)
  if (known.length === 0) return null
  return known.reduce((sum, item) => sum + (item.sizeBytes ?? 0), 0)
}

const countReason = (items: ReadonlyArray<Leftover>, reason: string): number =>
  items.filter(item => (reason === 'safe' ? Reasons.of(item).length === 0 : Reasons.of(item).some(each => each === reason))).length

const detailOf = (model: typeof PanelModel.Type, id: string): LeftoverDetail | null | undefined => model.details[id]

/** The verbs a row can offer, by reason: a copy that holds work lands, one that holds files saves, else it goes. */
const verbFor = (item: Leftover, reasons: ReadonlyArray<LeftoverReason>): LeftoverAction | undefined => {
  if (reasons.includes('unlanded')) return 'land'
  if (reasons.includes('ignored-files')) return 'rescue'
  // Something is using it: the row names the holder instead of offering a verb that would be refused.
  if (reasons.includes('in-use')) return undefined
  return item.removable ? 'remove' : undefined
}

/** What a held commit's state reads, as a word: colour never carries a state alone (DESIGN rule 9). */
const landedLabels = {
  'durable-ref': 'on a bookmark',
  content: 'landed by content',
  'other-copy': 'other copy only',
  no: 'local only',
  unknown: '?',
} satisfies Record<LandedState, string>

const landedLabel = (commit: HeldCommit): string => (commit.pushed ? 'pushed' : landedLabels[commit.landed])

/** Whether the reason chip keeps a row: `safe` matches the absence of every reason, any other matches one of them. */
const matchesReason = (wanted: string, reasons: ReadonlyArray<LeftoverReason>): boolean => {
  if (wanted === '') return true
  if (wanted === 'safe') return reasons.length === 0
  return reasons.some(reason => reason === wanted)
}

/** Every reason's words, keyed as text: a group key from the address bar reads as a label without a cast. */
const reasonLabelOf = new Map<string, string>(Object.entries(reasonLabels))

const labelOfReason = (key: string): string | undefined => reasonLabelOf.get(key)

/** The group a row falls in: the reason it groups under, its kind, or its project. */
const groupKeyOf = (group: string, item: Leftover): string => {
  if (group === 'kind') return item.kind
  if (group === 'project') return item.project ?? 'No project'
  // Narrowed to a thread, a row says what the clean-up does with it, in the card's words: an open thread is no fault to report.
  return item.plan?.verb ?? Reasons.primary(item)
}

/** The colour a row's state reads in: what the clean-up keeps asks for a decision, the rest waits for the thread or is safe. */
const toneOf = (item: Leftover): LeftoverReason | 'safe' => {
  if (item.plan === undefined) return Reasons.primary(item)
  if (item.plan.verb === 'keep') return 'unlanded'
  return item.ownerGone ? 'safe' : 'in-use'
}

/** The section titles, GitHub's "Active" / "Stale" in this panel's words: what is at stake, then what is safe to remove. */
const sectionLabels = new Map<string, string>(
  Object.entries({
    keep: 'Keep',
    'turn-off': 'Turn off',
    run: 'Run',
    stop: 'Stop',
    delete: 'Delete',
    unlanded: 'Holds work',
    'in-use': 'In use',
    'ignored-files': 'Holds ignored files',
    pictures: 'Holds pictures',
    unreadable: 'Could not be read',
    safe: 'Safe to remove',
  }),
)

/** A kind as a person reads it beside the name. */
const kindLabels = new Map<string, string>(
  Object.entries({
    workspace: 'thread copy',
    'unlanded-thread': 'idle thread',
    'jj-workspace': 'jj workspace',
    'git-lock': 'git lock',
    process: 'process',
    run: 'run',
    artifact: 'artifact',
  }),
)

/** The one line that says what a copy holds: the holder first, then the work, then the files; nothing is a dash. */
const holdsOf = (item: Leftover): string => {
  if (item.plan !== undefined) {
    if (item.plan.verb === 'keep') return 'Keep'
    return item.ownerGone ? 'Ready' : `${item.plan.label} once archived`
  }
  const parts = [
    item.inUse === null || item.inUse === undefined ? null : `used by ${item.inUse.by}${item.inUse.pid === null ? '' : ` ${String(item.inUse.pid)}`}`,
    (item.commits ?? 0) === 0 ? null : TextKit.plural({ count: item.commits ?? 0, one: 'commit' }),
    (item.ignoredFiles ?? 0) === 0 ? null : TextKit.plural({ count: item.ignoredFiles ?? 0, one: 'ignored file' }),
    (item.pictures ?? 0) === 0 ? null : TextKit.plural({ count: item.pictures ?? 0, one: 'picture' }),
    Reasons.of(item).includes('unreadable') ? 'not readable' : null,
    item.gone === true ? 'checkout gone' : null,
  ].filter((part): part is string => part !== null)
  if (parts.length === 0) return 'nothing'
  const [first = '', ...rest] = parts
  return [first.charAt(0).toUpperCase() + first.slice(1), ...rest].join(' · ')
}

/** The one line a row says while it has no detail, or a doubt instead of one. */
const detailBody = (h: Html.H<typeof PanelMessage.Type>, model: typeof PanelModel.Type, detail: LeftoverDetail | null | undefined) => {
  if (detail === undefined) return h.p.class(styles.note).children(model.busy ? 'Reading what it holds…' : 'What it holds is read when the row opens.')
  if (detail === null) return h.p.class(styles.note).children('Its owner listed nothing it could read.')
  return h.p.class(styles.blocked).children(detail.error ?? 'Its owner could not read what it holds.')
}

const verbLabels = { land: 'Land', abandon: 'Abandon', rescue: 'Save files', remove: 'Remove' } as const

/** What each verb does, said where the verb is (its tip and its accessible name): the whole job is telling Land from Remove. */
const verbConsequences = {
  land: 'keeps the commits on a bookmark',
  abandon: 'drops the commits; Undo brings them back',
  rescue: 'copies the ignored files out',
  remove: 'deletes the folder; cannot be undone',
} as const

/** What confirming one row of a thread's clean-up does, beside the verb the card gives it: "Remove" on a step would read as dropping the step, and it runs it. */
const planConsequences = {
  run: 'makes this call now',
  'turn-off': 'will not fire again',
  stop: 'ends it',
  delete: 'cannot be undone',
} as const

const removeWords = (item: Leftover): { readonly label: string; readonly consequence: string } =>
  item.plan === undefined || item.plan.verb === 'keep'
    ? { label: verbLabels.remove, consequence: verbConsequences.remove }
    : { label: item.plan.label, consequence: planConsequences[item.plan.verb] }

/** Whether its button deletes: only that one is red, with the bin. */
const deletes = (item: Leftover): boolean => item.plan === undefined || item.plan.verb === 'keep' || item.plan.verb === 'delete'

/** The row's own action, as GitHub's trash-and-`⋯`: the one verb its state points at, then the drawer. */
const rowActions = (h: Html.H<typeof PanelMessage.Type>, model: typeof PanelModel.Type, item: Leftover) => {
  const verb = verbFor(item, Reasons.of(item))
  const open = model.expanded === item.id
  return h.div.class(styles.actions).children(
    verb !== undefined && verbButton(h, model, item, verb),
    Button(h, { props: { type: 'button' }, onPress: PanelMessage.ToggledExpand({ id: open ? '' : item.id }) })
      .attr('data-row-action', 'expand')
      .attr('aria-label', `${open ? 'Hide' : 'Show'} what ${item.title} holds`)
      .attr('aria-expanded', open ? 'true' : 'false')
      .class(classes(buttonClasses.iconSm, phoneTargets))
      .children(h.span.attr('aria-hidden', 'true').class(iconMasks.dots)),
  )
}

/** The row's verb as a button: what deletes is the danger one, with its icon; the others are quiet secondaries. */
const verbButton = (h: Html.H<typeof PanelMessage.Type>, model: typeof PanelModel.Type, item: Leftover, verb: LeftoverAction) =>
  verb === 'remove'
    ? Button(h, { props: { type: 'button', disabled: model.busy }, onPress: PanelMessage.AskedFor({ action: verb, ids: [item.id] }) })
        .attr('data-row-action', verb)
        .attr('aria-label', `${removeWords(item).label} ${item.title}: ${removeWords(item).consequence}; opens a preview first`)
        .attr('data-tip', `${removeWords(item).label}… · ${removeWords(item).consequence}`)
        .class(classes(deletes(item) ? buttonClasses.dangerGhost : buttonClasses.secondarySm, phoneTargets))
        .children(
          deletes(item) && h.span.attr('aria-hidden', 'true').class(iconMasks.trash),
          item.plan === undefined ? removeWords(item).label : `${removeWords(item).label}…`,
        )
    : Button(h, { props: { type: 'button', disabled: model.busy }, onPress: PanelMessage.AskedFor({ action: verb, ids: [item.id] }) })
        .attr('data-row-action', verb)
        .attr('aria-label', `${verbLabels[verb]} ${item.title}: ${verbConsequences[verb]}; opens a preview first`)
        .attr('data-tip', `${verbLabels[verb]} · ${verbConsequences[verb]}`)
        .class(classes(buttonClasses.secondarySm, phoneTargets))
        .children(verbLabels[verb])

const commitRows = (h: Html.H<typeof PanelMessage.Type>, model: typeof PanelModel.Type, detail: LeftoverDetail) =>
  h.div.class(styles.block).children(
    h.h4.class(styles.blockTitle).children(`${TextKit.plural({ count: detail.commits.length, one: 'commit' })} nothing else keeps`),
    h.div
      .class(classes(styles.item, styles.itemHead))
      .children(h.span.children('Subject'), h.span.children('Change'), h.span.children('Updated'), h.span.children('Lines'), h.span.children('State')),
    ...detail.commits.map(commit =>
      h.div
        .key(commit.changeId)
        .attr('data-commit', commit.changeId)
        .attr('data-table-row', '')
        .class(styles.item)
        .children(
          h.span.class(styles.subject).attr('data-tip', commit.description).children(commit.description),
          h.span.class(styles.mono).attr('data-tip', `change ${commit.changeId} · commit ${commit.commitId}`).children(commit.changeId.slice(0, 12)),
          h.span.class(styles.muted).children(ageOf(model, commit.at, 'detail')),
          h.span.class(styles.muted).children(`+${String(commit.insertions)} −${String(commit.deletions)}`),
          h.span.class(styles.muted).attr('data-landed', commit.landed).children(landedLabel(commit)),
        ),
    ),
  )

/** How many ignored files a drawer lists before "Show all": a build cache holds thousands nobody reads one by one. */
const filesShown = 8

const fileRows = (h: Html.H<typeof PanelMessage.Type>, model: typeof PanelModel.Type, id: string, files: LeftoverDetail['files']) => {
  const all = model.allFiles === id
  const ordered = [...files.filter(file => file.looksSecret), ...files.filter(file => !file.looksSecret)]
  const shown = all ? ordered : ordered.slice(0, filesShown)
  const sized = files.some(file => file.sizeBytes !== null)
  return h.div.class(styles.block).children(
    h.h4.class(styles.blockTitle).children(`${TextKit.plural({ count: files.length, one: 'ignored file' })} a removal would delete`),
    h.div.class(classes(styles.item, styles.itemHead)).children(h.span.children('Path'), sized && h.span.children('Size'), h.span.children('Flag')),
    ...shown.map(file =>
      h.div
        .key(file.path)
        .attr('data-ignored-file', file.path)
        .attr('data-table-row', '')
        .class(styles.item)
        .children(
          h.span.class(classes(styles.subject, styles.mono)).attr('data-tip', file.path).children(file.path),
          sized && h.span.class(styles.muted).children(bytes(file.sizeBytes)),
          h.span.class(file.looksSecret ? styles.secret : styles.muted).children(file.looksSecret ? 'looks secret' : ''),
        ),
    ),
    !(files.length <= filesShown) &&
      Button(h, { props: { type: 'button' }, onPress: PanelMessage.ShowedAllFiles({ id: all ? '' : id }) })
        .attr('data-files-toggle', all ? 'fewer' : 'all')
        .class(classes(buttonClasses.ghostSm, phoneTargets, styles.filesToggle))
        .children(all ? 'Show fewer' : `Show all ${String(files.length)}`),
  )
}

/** The drawer under an opened row: where it is, the work and files it holds as lines, and the verbs the row has no room for. */
const detailView = (h: Html.H<typeof PanelMessage.Type>, model: typeof PanelModel.Type, item: Leftover) => {
  const detail = detailOf(model, item.id)
  const reasons = Reasons.of(item)
  const primary = verbFor(item, reasons)
  const others = (['abandon', 'remove'] as const).filter(
    verb => verb !== primary && (verb === 'abandon' ? reasons.includes('unlanded') : reasons.includes('ignored-files') && !reasons.includes('unlanded')),
  )
  return h.div
    .key(`${item.id}-detail`)
    .attr('data-leftover-detail', item.id)
    .class(styles.detail)
    .children(
      // Why Remove waits, first: under a long file list it scrolled out of view the moment the list arrived.
      (item.blockers ?? []).length !== 0 &&
        h.div.children(...(item.blockers ?? []).map((blocker, index) => h.p.key(String(index)).class(styles.note).children(blocker.message))),
      detail === undefined || detail === null || detail.error !== null
        ? detailBody(h, model, detail)
        : [
            detail.commits.length === 0 ? null : commitRows(h, model, detail),
            detail.files.length === 0 ? null : fileRows(h, model, item.id, detail.files),
            detail.commits.length === 0 && detail.files.length === 0 ? h.p.class(styles.note).children('Nothing in it that is not kept elsewhere.') : null,
          ],
      others.length !== 0 &&
        h.div.class(styles.more).children(
          ...others.map(verb =>
            Button(h, { props: { type: 'button', disabled: model.busy }, onPress: PanelMessage.AskedFor({ action: verb, ids: [item.id] }) })
              .key(verb)
              .attr('data-row-action', verb)
              .attr('data-tip', verbConsequences[verb])
              .class(classes(verb === 'remove' ? buttonClasses.dangerGhost : buttonClasses.ghostSm, phoneTargets))
              .children(verbLabels[verb]),
          ),
          h.span.class(styles.muted).children(others.map(verb => verbConsequences[verb]).join(' · ')),
        ),
    )
}

/** `few`: a short clean-up, drawn without boxes to tick, sizes nobody measured or ages that are all alike. */
const rowView = (
  h: Html.H<typeof PanelMessage.Type>,
  model: typeof PanelModel.Type,
  item: Leftover,
  options: { readonly largest: number; readonly few: boolean },
) => {
  const { largest, few } = options
  const plan = rowWhyOf(item)
  const reason = toneOf(item)
  const hasSize = (item.sizeBytes ?? null) !== null
  const open = model.expanded === item.id
  const selected = model.selected.includes(item.id)
  const share = hasSize && largest > 0 ? Math.max(4, Math.round(((item.sizeBytes ?? 0) / largest) * 100)) : 0
  return [
    h.div
      .key(item.id)
      .attr('data-leftover', item.id)
      .attr('data-reason', reason)
      .attr('data-selected', selected ? '' : undefined)
      .attr('data-open', open ? '' : undefined)
      .attr('role', 'listitem')
      .class(classes(styles.row, few ? styles.fewGrid : styles.wideGrid))
      .children(
        !few &&
          h.div.class(styles.checkCell).children(
            item.plan?.verb !== 'keep' &&
              h.input
                .attr('type', 'checkbox')
                .attr('data-select', item.id)
                .attr('aria-label', `Select ${item.title}`)
                .attr('checked', selected ? '' : undefined)
                .class(styles.check)
                .on('change', () => PanelMessage.ToggledSelect({ id: item.id })),
          ),
        few &&
          item.plan !== undefined &&
          h.span
            .attr('data-leftover-verb', item.plan.verb)
            .attr('data-tone', item.plan.tone)
            .class(classes(styles.verb, styles.verbTone))
            .children(item.plan.label),
        h.div.class(styles.name).children(
          h.div.class(styles.nameLine).children(
            h.button
              .attr('type', 'button')
              .attr('data-leftover-title', item.id)
              .attr('data-tip', item.path ?? item.title)
              .attr('aria-expanded', open ? 'true' : 'false')
              .class(few ? styles.plainName : styles.chip)
              .on('click', () => PanelMessage.ToggledExpand({ id: open ? '' : item.id }))
              .children(
                h.span
                  .attr('aria-hidden', 'true')
                  .class(classes(styles.chevron, open ? styles.chevronOpen : false))
                  .children('▸'),
                h.span.class(few ? styles.wholeText : styles.chipText).children(item.title),
              ),
            !(item.path === null || item.path === undefined) &&
              Button(h, { props: { type: 'button' }, onPress: PanelMessage.Copied({ text: item.path }) })
                .attr('data-row-action', 'copy-name')
                .attr('aria-label', `Copy the path of ${item.title}`)
                .attr('data-tip', 'Copy path')
                .class(classes(buttonClasses.iconSm, styles.copyIcon))
                .children(h.span.attr('aria-hidden', 'true').class(iconMasks.copy)),
          ),
          // Why the clean-up keeps it, or what it runs, is what a person decides on: it wraps instead of ending in dots.
          plan === null || plan.why === null
            ? h.span
                .class(styles.where)
                .attr('data-tip', item.path ?? item.detail)
                .children(`${kindLabels.get(item.kind) ?? item.kind} · ${item.path ?? item.detail}`)
            : h.span.class(styles.why).attr('data-leftover-why', '').children(plan.why),
        ),
        !few &&
          h.div.class(styles.facts).children(
            h.span
              .class(styles.updated)
              .attr('data-tip', item.since === null || item.since === undefined ? '' : TextKit.timestamp({ at: item.since }))
              .children(ageOf(model, item.since, 'detail')),
            h.span
              .attr('data-leftover-work', '')
              .attr('data-leftover-reason', reason)
              .attr('data-reason', reason)
              .class(styles.holds)
              .children(
                h.span.attr('aria-hidden', 'true').class(styles.glyph).attr('data-reason', reason),
                h.span.class(styles.holdsText).children(holdsOf(item)),
              ),
            h.span
              .attr('data-leftover-size', hasSize ? String(item.sizeBytes) : 'unknown')
              .attr('data-tip', hasSize ? '' : 'Not measured yet: Rescan in the Storage panel measures it')
              .attr('aria-label', hasSize ? undefined : 'Size not measured')
              .class(classes(styles.size, hasSize ? false : styles.unknown))
              .children(
                hasSize ? bytes(item.sizeBytes) : '?',
                hasSize &&
                  h.span
                    .attr('aria-hidden', 'true')
                    .class(styles.track)
                    .children(h.span.class(styles.fill).style({ width: `${String(share)}%` })),
              ),
          ),
        rowActions(h, model, item),
      ),
    open ? detailView(h, model, item) : null,
  ]
}

/** A clean-up's verb in the card's word, and what it rests on: the exact call, or what makes the delete safe. */
interface ReceiptPlan {
  readonly label: string
  readonly why: string | null
  readonly danger: boolean
}

const receiptPlanOf = (item: Leftover): ReceiptPlan | null =>
  item.plan === undefined
    ? null
    : {
        label: item.plan.label,
        why: CleanupPlan.detailOf(item.plan) ?? (item.plan.verb === 'stop' ? planConsequences.stop : null),
        danger: item.plan.verb === 'delete',
      }

/** The row's second line: the reason, or for a running thing what stopping it means; the exact call stays in its drawer. */
const rowWhyOf = (item: Leftover): { readonly why: string | null } | null => {
  const plan = receiptPlanOf(item)
  return plan === null ? null : { why: plan.why }
}

interface ReceiptRow {
  readonly key: string
  readonly title: string
  readonly ids: ReadonlyArray<string>
  readonly outcome: PreviewItem['outcome']
  readonly note: string | null
  readonly commits: number
  readonly files: number
  readonly bytes: number | null
  /** What confirming does to it, when the receipt is a thread's clean-up. */
  readonly plan: ReceiptPlan | null
}

/**
 * A receipt's rows, identical ones folded: a scan can list the same name forty times (`system-prompt.md`), and a sheet
 * that repeats it forty times says nothing a single `×40` does not. Only rows the sheet would draw the same fold, so a
 * blocked copy never disappears into a row that will act.
 */
const receiptRows = (items: ReadonlyArray<PreviewItem>, frees: boolean, plans: ReadonlyMap<string, ReceiptPlan>): ReadonlyArray<ReceiptRow> => {
  const folded = new Map<string, { readonly first: PreviewItem; readonly ids: Array<string>; readonly bytes: Array<number>; commits: number; files: number }>()
  for (const item of items) {
    const key = JSON.stringify([item.outcome, item.title, item.note ?? '', plans.get(item.id) ?? ''])
    const entry = folded.get(key)
    if (entry === undefined) {
      folded.set(key, { first: item, ids: [item.id], bytes: item.bytes === null ? [] : [item.bytes], commits: item.commits, files: item.files })
      continue
    }
    entry.ids.push(item.id)
    entry.commits += item.commits
    entry.files += item.files
    if (item.bytes !== null) entry.bytes.push(item.bytes)
  }
  return [...folded.entries()].map(([key, entry]) => ({
    key,
    title: entry.first.title,
    ids: entry.ids,
    outcome: entry.first.outcome,
    note: entry.first.note,
    commits: entry.commits,
    files: entry.files,
    // A total of some measured rows would understate the rest: the fold names a size only when every copy has one.
    bytes: !frees || entry.bytes.length !== entry.ids.length ? null : entry.bytes.reduce((sum, value) => sum + value, 0),
    plan: plans.get(entry.first.id) ?? null,
  }))
}

/** What one folded row holds, in the words a person needs: nothing for zero, so a `0 commits · 0 files` is never drawn. */
const holdsWords = (row: ReceiptRow): string =>
  [row.commits === 0 ? null : TextKit.plural({ count: row.commits, one: 'commit' }), row.files === 0 ? null : TextKit.plural({ count: row.files, one: 'file' })]
    .filter((part): part is string => part !== null)
    .join(' · ')

const receiptRowView = (h: Html.H<typeof PanelMessage.Type>, row: ReceiptRow) => {
  const holds = holdsWords(row)
  const freed = row.note ?? row.plan?.why ?? (row.bytes === null ? '' : `frees ${bytes(row.bytes)}`)
  return h.div
    .key(row.key)
    .attr('data-receipt-group', row.title)
    .attr('data-outcome', row.outcome)
    .class(styles.receiptRow)
    .children(
      h.span
        .attr('data-receipt-name', '')
        .class(styles.receiptName)
        .children(
          h.span.class(styles.wholeText).children(row.title),
          row.ids.length !== 1 && [
            ' ',
            h.span
              .attr('data-receipt-repeated', String(row.ids.length))
              .class(panelClasses.chip)
              .children(`×${String(row.ids.length)}`),
          ],
        ),
      row.plan !== null
        ? h.span
            .attr('data-receipt-verb', '')
            .class(row.plan.danger ? styles.danger : styles.muted)
            .children(row.plan.label)
        : holds === ''
          ? h.span.class(styles.muted)
          : h.span.attr('data-receipt-holds', '').class(styles.muted).children(holds),
      freed === ''
        ? h.span.class(styles.note)
        : h.span
            .attr('data-receipt-freed', '')
            .class(classes(row.outcome === 'blocked' ? styles.danger : styles.note, styles.wraps))
            .children(freed),
    )
}

/** The least a clean-up says it frees: under a mebibyte the number is noise beside what it deletes. */
const worthSaying = 1_048_576

/** The most names the line above the button holds; the list under it has them all. */
const namedFinal = 3

/** What confirming cannot take back, by name, for the line a person reads right above the button; null when all of it can be. */
const finalWords = (pressed: ReadonlyArray<Leftover>): string | null => {
  const final = CleanupPlan.finalOf(pressed)
  if (final.length === 0) return null
  const named = final.slice(0, namedFinal).map(item => `${item.plan?.verb === 'run' ? 'running' : 'deleting'} “${item.title}”`)
  return `${named.join(', ')}${final.length > namedFinal ? ` and ${String(final.length - namedFinal)} more` : ''}.`
}

const receiptView = (h: Html.H<typeof PanelMessage.Type>, model: typeof PanelModel.Type, receipt: LeftoverPreview) => {
  const cleanup = model.thread !== '' && receipt.action === 'remove'
  const acting = new Set(receipt.items.filter(item => item.outcome === 'will').map(item => item.id))
  const pressed = model.items.filter(item => acting.has(item.id))
  // What stays is part of the answer: a person confirming a clean-up sees what it leaves behind, and why.
  const listed = new Set(receipt.items.map(item => item.id))
  const kept = cleanup ? model.items.filter(item => item.plan?.verb === 'keep' && !listed.has(item.id)) : []
  const final = cleanup ? finalWords(pressed) : null
  const failure = cleanup ? CleanupPlan.failureOf(pressed) : null
  const verb = { land: 'Land', abandon: 'Abandon', remove: 'Remove', rescue: 'Save files' }[receipt.action]
  const primary = {
    land: `Land ${String(receipt.counts.will)} commit${receipt.counts.will === 1 ? '' : 's'}`,
    abandon: `Abandon ${String(receipt.counts.will)} commit${receipt.counts.will === 1 ? '' : 's'}`,
    rescue: `Save ${String(receipt.counts.will)} file set${receipt.counts.will === 1 ? '' : 's'}`,
    // A thread's rows are runs, wakes and folders alike, so the receipt names the clean-up and not copies.
    remove: model.thread === '' ? `Remove ${String(receipt.counts.will)} ${receipt.counts.will === 1 ? 'copy' : 'copies'}` : CleanupPlan.pressOf(pressed),
  }[receipt.action]
  // The receipt promises an order, so it lists the one the clean-up runs in, whatever order its ids were asked in.
  const planned = new Map(model.items.map(item => [item.id, item.plan]))
  const ordered = cleanup ? CleanupPlan.inRunOrder(receipt.items, item => planned.get(item.id)) : receipt.items
  const plans = new Map(
    cleanup
      ? model.items.flatMap(item => {
          const plan = receiptPlanOf(item)
          return plan === null ? [] : [[item.id, plan] as const]
        })
      : [],
  )
  return (
    h.div
      .attr('data-receipt', receipt.action)
      .attr('data-scroll-lock', '')
      // On a phone the shell's round New button would lie on the sheet's last line, the rule for a failed step: this hides it.
      .attr('data-panel-bottom-bar', '')
      .attr('role', 'region')
      .attr('aria-label', `${verb} receipt`)
      .class(styles.receipt)
      .children(
        h.div
          .class(styles.receiptHead)
          .children(
            h.h3.class(styles.receiptTitle).children(cleanup ? 'What happens when you confirm' : primary),
            h.span
              .class(styles.sectionMeta)
              .children(
                [
                  cleanup ? CleanupPlan.creditOfAll(model.items) : null,
                  receipt.bytes === null || (cleanup && receipt.bytes < worthSaying) ? null : `frees ${bytes(receipt.bytes)} of disk`,
                  receipt.counts.blocked === 0 ? null : `${String(receipt.counts.blocked)} blocked`,
                  receipt.counts.skipped === 0 ? null : `${String(receipt.counts.skipped)} already gone`,
                ]
                  .filter((line): line is string => line !== null)
                  .join(' · '),
              ),
          ),
        receipt.blocked === null ? [] : h.p.class(styles.blocked).children(receipt.blocked),
        // What cannot be undone stands right above the button that does it, by name; what a failure skips is under the list.
        receipt.action === 'remove' && (!cleanup || final !== null)
          ? h.p
              .attr('data-receipt-final', '')
              .class(styles.warning)
              .children(
                h.span.class(styles.warningLead).children(cleanup ? 'Cannot be undone: ' : 'Cannot be undone. '),
                final ?? 'A copy that still holds work cannot run this: land or abandon it first.',
              )
          : [],
        h.div.class(styles.receiptFoot).children(
          Button(h, { props: { type: 'button', disabled: model.busy || receipt.counts.will === 0 }, onPress: PanelMessage.Confirmed() })
            .attr('data-receipt-run', receipt.action)
            .class(classes(receipt.action === 'remove' && (!cleanup || pressed.some(deletes)) ? buttonClasses.danger : buttonClasses.secondarySm, phoneTargets))
            .children(receipt.counts.will === 0 ? 'Nothing to do' : primary),
          Button(h, { props: { type: 'button' }, onPress: PanelMessage.ClosedReceipt() })
            .attr('data-receipt-cancel', '')
            .class(classes(buttonClasses.ghostSm, phoneTargets))
            .children('Cancel'),
          h.span.class(styles.keyHint).children(h.span.class(styles.note).children('Esc closes this')),
        ),
        h.div.class(styles.receiptList).children(
          ...receiptRows(ordered, receipt.action === 'remove' || receipt.action === 'rescue', plans).map(row => receiptRowView(h, row)),
          ...kept.map(item =>
            h.div
              .key(`kept-${item.id}`)
              .attr('data-receipt-kept', item.title)
              .class(styles.receiptRow)
              .children(
                h.span.class(styles.receiptName).children(h.span.class(styles.wholeText).children(item.title)),
                h.span.class(styles.kept).children('Keep'),
                h.span.class(classes(styles.note, styles.wraps)).children(item.plan === undefined ? '' : (CleanupPlan.detailOf(item.plan) ?? '')),
              ),
          ),
        ),
        receipt.action === 'abandon'
          ? h.p.class(styles.note).children('Reversible: the repository’s own operation log brings these commits back with Undo.')
          : [],
        failure === null ? [] : h.p.attr('data-receipt-failure', '').class(styles.note).children(failure),
        receipt.action === 'rescue'
          ? h.p.class(styles.note).children('Copies the ignored files to the installation’s rescued folder, keeping their paths.')
          : [],
      )
  )
}

/** The selected copies the loaded list still shows: the URL keeps ids across a reload the read has not answered yet. */
const chosenOf = (model: typeof PanelModel.Type): ReadonlyArray<Leftover> => (model.loaded ? model.items.filter(item => model.selected.includes(item.id)) : [])

const selectionBar = (h: Html.H<typeof PanelMessage.Type>, model: typeof PanelModel.Type, chosen: ReadonlyArray<Leftover>) => {
  const known = totalOf(chosen)
  const safe = chosen.filter(item => Reasons.of(item).length === 0).length
  const action = (verb: LeftoverAction) =>
    Button(h, { props: { type: 'button', disabled: model.busy }, onPress: PanelMessage.Asked({ action: verb }) })
      .attr('data-bulk-action', verb)
      .attr('data-tip', verbConsequences[verb])
      .class(classes(verb === 'remove' ? buttonClasses.dangerGhost : buttonClasses.ghostSm, phoneTargets))
      .children(verbLabels[verb])
  return h.div
    .attr('data-selection-bar', '')
    .attr('role', 'toolbar')
    .attr('aria-label', 'Selection')
    .class(styles.bar)
    .children(
      h.p
        .class(styles.barText)
        .children(`${String(chosen.length)} selected${known === null ? '' : ` · ${bytes(known)}`}${safe === chosen.length ? ' · all safe' : ''}`),
      action('land'),
      action('abandon'),
      action('rescue'),
      action('remove'),
      h.span.class(styles.spacer).children(
        Button(h, { props: { type: 'button' }, onPress: PanelMessage.ClearedSelection() })
          .attr('data-bulk-action', 'clear')
          .class(classes(buttonClasses.ghostSm, phoneTargets))
          .children('Clear'),
      ),
    )
}

/** The one column header every section's card lines up under (the seats' round 3: one header, not one per card). */
const columnHeader = (h: Html.H<typeof PanelMessage.Type>, options: { readonly narrowed: boolean; readonly few: boolean }) =>
  h.div
    .key('columns')
    .attr('data-leftovers-columns', '')
    .class(classes(styles.headRow, options.few ? styles.fewGrid : styles.wideGrid))
    .attr('aria-hidden', 'true')
    .children(
      h.span.children(options.few ? 'What happens' : ''),
      h.span.children(options.narrowed ? 'Item' : 'Copy'),
      !options.few && h.span.children('Updated'),
      !options.few && h.span.children(options.narrowed ? 'Status' : 'Holds'),
      !options.few && h.span.class(styles.end).children('Size'),
      h.span.class(styles.end).children('Action'),
    )

/** One section: its title and totals, then the card with its rows and its one bulk verb. */
const sectionView = (h: Html.H<typeof PanelMessage.Type>, model: typeof PanelModel.Type, group: RowGroup, largest: number) => {
  const total = totalOf(group.items)
  const safe = model.group === 'reason' && group.key === 'safe'
  const folded = model.collapsed.includes(group.key)
  return h.section
    .key(group.key)
    .attr('data-leftover-group', group.key)
    .attr('aria-label', group.label)
    .class(styles.section)
    .children(
      h.div.class(styles.sectionHead).children(
        h.h3.class(styles.sectionTitle).children(
          h.button
            .attr('type', 'button')
            .attr('data-section-toggle', group.key)
            .attr('aria-expanded', folded ? 'false' : 'true')
            .class(styles.sectionToggle)
            .on('click', () => PanelMessage.ToggledSection({ key: group.key }))
            .children(
              h.span
                .attr('aria-hidden', 'true')
                .class(classes(styles.chevron, folded ? false : styles.chevronOpen))
                .children('▸'),
              group.label,
              h.span.class(styles.sectionMeta).children(`${String(group.items.length)}${total === null ? '' : ` · ${bytes(total)}`}`),
            ),
        ),
        !folded &&
          !(group.items.length < 2) &&
          group.key !== 'keep' &&
          h.span.class(styles.sectionAction).children(
            Button(h, { props: { type: 'button' }, onPress: PanelMessage.SelectGroup({ ids: group.items.map(item => item.id) }) })
              .attr('data-group-header', group.key)
              .attr('aria-label', `Select all ${String(group.items.length)} in ${group.label}`)
              .class(classes(buttonClasses.ghostSm, phoneTargets))
              .children('Select all'),
          ),
      ),
      !folded &&
        h.div
          .class(styles.card)
          .attr('role', 'list')
          .attr('aria-label', group.label)
          .children(
            ...group.items.flatMap(item => rowView(h, model, item, { largest, few: false })),
            safe &&
              group.items.length > 1 &&
              h.div.class(styles.foot).children(
                Button(h, {
                  props: { type: 'button', disabled: model.busy },
                  onPress: PanelMessage.AskedFor({ action: 'remove', ids: group.items.map(item => item.id) }),
                })
                  .attr('data-bulk-action', 'remove-safe')
                  .attr('data-tip', verbConsequences.remove)
                  .class(classes(buttonClasses.dangerGhost, phoneTargets))
                  .children(`Remove all ${String(group.items.length)}${total === null ? '' : ` · ${bytes(total)}`}…`),
              ),
          ),
    )
}

/** Up to this many rows, a thread's clean-up is one plain list. */
const fewRows = 10

/** A short clean-up is read whole: one list in the order it runs, with nothing to search, filter, sort or tick. */
const isFew = (model: typeof PanelModel.Type): boolean =>
  model.thread !== '' && model.loaded && model.items.length <= fewRows && model.q === '' && model.reason === ''

/** What a selection may hold: a row the clean-up keeps is not one of its choices. */
const selectable = (items: ReadonlyArray<Leftover>): ReadonlyArray<Leftover> => items.filter(item => item.plan?.verb !== 'keep')

/**
 * The panel's keys: `j`/`k` walk the rows, `x` selects the open one, `a` selects the group, `l`/`d`/`r` open the receipt
 * for the selection (never act), `Esc` closes the receipt or the row. Typed inside a field, no key is ours.
 */
const keyOf = (model: typeof PanelModel.Type, rows: ReadonlyArray<Leftover>, key: string, editable: boolean): typeof PanelMessage.Type | undefined => {
  if (editable) return undefined
  const index = rows.findIndex(item => item.id === model.expanded)
  const move = (by: number) => {
    if (rows.length === 0) return undefined
    const next = Math.min(rows.length - 1, Math.max(0, (index === -1 ? 0 : index) + by))
    const target = rows[next]
    return target === undefined ? undefined : PanelMessage.ToggledExpand({ id: target.id })
  }
  switch (key) {
    case 'j':
    case 'ArrowDown':
      return move(1)
    case 'k':
    case 'ArrowUp':
      return move(-1)
    case 'x':
    case ' ':
      return isFew(model) || !selectable(rows).some(item => item.id === model.expanded) ? undefined : PanelMessage.ToggledSelect({ id: model.expanded })
    case 'a':
      return isFew(model) ? undefined : PanelMessage.SelectGroup({ ids: selectable(rows).map(item => item.id) })
    case 'l':
      return chosenOf(model).length === 0 ? undefined : PanelMessage.Asked({ action: 'land' })
    case 'd':
      return chosenOf(model).length === 0 ? undefined : PanelMessage.Asked({ action: 'abandon' })
    case 'r':
      return chosenOf(model).length === 0 ? undefined : PanelMessage.Asked({ action: 'remove' })
    case 'Escape':
      return model.receipt !== null ? PanelMessage.ClosedReceipt() : model.expanded === '' ? undefined : PanelMessage.ToggledExpand({ id: '' })
    default:
      return undefined
  }
}

/** The part of the Model a link decides. */
const shownBy = (values: PanelUrlValues<typeof url.fields>) => ({
  group: oneOf(groups, values.group, 'reason'),
  sort: oneOf(sorts, values.sort, 'size'),
  reason: oneOf(reasons, values.reason, ''),
  kind: values.kind,
  q: values.q,
  path: values.path,
  thread: values.thread,
  selected: [...values.selected],
  collapsed: [...values.collapsed],
})

export const PanelNoDeps = PanelDef.make({
  init: $ =>
    $.set({
      items: [],
      kinds: [],
      overBudget: [],
      asOf: 0,
      cached: false,
      now: 0,
      loaded: false,
      busy: false,
      error: '',
      notice: '',
      group: 'reason',
      sort: 'size',
      reason: '',
      kind: '',
      q: '',
      path: '',
      thread: '',
      threadTitle: null,
      selected: [],
      collapsed: [],
      expanded: '',
      allFiles: '',
      details: {},
      receipt: null,
      results: [],
    }).run(OpenLeftovers.make({})),
  update: {
    Loaded: ($, { items, kinds, overBudget, asOf, cached, now, title }) =>
      $.evolve({ threadTitle: title ?? null, items, kinds, overBudget, asOf, cached, now, loaded: true, busy: false, error: '' }),
    Failed: ($, { message }) => $.evolve({ error: message, busy: false }),
    Opened: ($, values) => $.evolve(shownBy(values)).run(LoadLeftovers.make({ refresh: false, thread: values.thread })),
    ReadUrl: ($, values) => {
      if (values.thread === $.model.thread) return $.evolve(shownBy(values))
      // Another thread's rows never stay on screen under this one's name while its own are read.
      return $.evolve({ ...shownBy(values), items: [], loaded: false, expanded: '', receipt: null }).run(
        LoadLeftovers.make({ refresh: false, thread: values.thread }),
      )
    },
    ClearedThread: $ =>
      $.evolve({ thread: '', threadTitle: null, items: [], loaded: false, expanded: '', receipt: null, selected: [] }).run(
        LeaveThread.make({}),
        LoadLeftovers.make({ refresh: false, thread: '' }),
      ),
    LeftThread: $ => $.emit(IslandEvents.ParamsChanged({ params: { thread: '' } })),
    LoadedDetail: ($, { id, detail }) => $.evolve({ details: { ...$.model.details, [id]: detail }, busy: false }),
    Previewed: ($, { receipt }) => $.evolve({ receipt, busy: false, error: '' }),
    Ran: ($, { results, freedBytes }) =>
      $.evolve({
        results,
        receipt: null,
        busy: false,
        selected: [],
        notice: [
          results.every(result => result.done) ? `${String(results.length)} done.` : (results.find(result => !result.done)?.message ?? ''),
          freedBytes === undefined || freedBytes === 0 ? '' : `Freed ${bytes(freedBytes)}.`,
        ]
          .filter(part => part !== '')
          .join(' '),
      }).run(LoadLeftovers.make({ refresh: true, thread: $.model.thread })),
    PickedGroup: ($, { value }) => {
      const group = oneOf(groups, value, 'reason')
      return $.evolve({ group }).run(url.save({ group }))
    },
    PickedSort: ($, { value }) => {
      const sort = oneOf(sorts, value, 'size')
      return $.evolve({ sort }).run(url.save({ sort }))
    },
    PickedReason: ($, { value }) => {
      const reason = oneOf(reasons, value, '')
      return $.evolve({ reason }).run(url.save({ reason }))
    },
    Typed: ($, { value }) => $.evolve({ q: value }).run(url.save({ q: value })),
    ToggledSelect: ($, { id }) => {
      const selected = $.model.selected.includes(id) ? $.model.selected.filter(each => each !== id) : [...$.model.selected, id]
      return $.evolve({ selected }).run(url.save({ selected }))
    },
    SelectGroup: ($, { ids }) => {
      const selected = [...new Set([...$.model.selected, ...ids])]
      return $.evolve({ selected }).run(url.save({ selected }))
    },
    ClearedSelection: $ => $.evolve({ selected: [] }).run(url.save({ selected: [] })),
    ToggledSection: ($, { key }) => {
      const collapsed = $.model.collapsed.includes(key) ? $.model.collapsed.filter(each => each !== key) : [...$.model.collapsed, key]
      return $.evolve({ collapsed }).run(url.save({ collapsed }))
    },
    ToggledExpand: ($, { id }) => {
      if (id === '') return $.evolve({ expanded: '' })
      return $.evolve({ expanded: id, busy: true }).run(InspectLeftovers.make({ id, thread: $.model.thread }))
    },
    ShowedAllFiles: ($, { id }) => $.evolve({ allFiles: id }),
    Asked: ($, { action }) => {
      const chosen = chosenOf($.model).map(item => item.id)
      const ids = chosen.length > 0 ? chosen : $.model.expanded === '' ? [] : [$.model.expanded]
      if (ids.length === 0) return $.evolve({ notice: 'Select a copy first, or open one.' })
      return $.evolve({ busy: true, notice: '' }).run(PreviewLeftovers.make({ action, ids, thread: $.model.thread }))
    },
    AskedFor: ($, { action, ids }) =>
      ids.length === 0 ? $.evolve({}) : $.evolve({ busy: true, notice: '' }).run(PreviewLeftovers.make({ action, ids: [...ids], thread: $.model.thread })),
    Confirmed: $ => {
      const receipt = $.model.receipt
      if (receipt === null) return $.evolve({ busy: false })
      const ids = receipt.items.filter(item => item.outcome === 'will').map(item => item.id)
      return $.evolve({ busy: true }).run(RunLeftovers.make({ action: receipt.action, ids, token: receipt.token, thread: $.model.thread }))
    },
    ClosedReceipt: $ => $.evolve({ receipt: null, busy: false }),
    Refreshed: $ => $.evolve({ busy: true, error: '' }).run(LoadLeftovers.make({ refresh: true, thread: $.model.thread })),
    Copied: ($, { text }) => $.evolve({ notice: '' }).run(CopyPath.make({ text })),
    CopiedDone: $ => $.evolve({ notice: 'Path copied.' }),
    Key: $ => $.evolve({}),
  },
  subscriptions: () => [Subscription.make('leftoversUrl', url.changes.pipe(Stream.map(values => PanelMessage.ReadUrl(values))))],
  view: (h, model) => {
    const few = isFew(model)
    const rows = few ? visible(model) : sorted(model, visible(model))
    const chosen = chosenOf(model)
    const groups = groupsOf(model, rows)
    const safe = model.items.filter(item => Reasons.of(item).length === 0)
    const unread = model.kinds.filter(kind => kind.state !== 'ok')
    const empty = model.q === '' && model.reason === ''
    const narrowed = model.thread !== ''
    const ready = narrowed ? model.items.filter(item => item.removable && item.plan !== undefined && item.plan.verb !== 'keep') : []
    const waiting = narrowed && model.items.some(item => !item.ownerGone)
    const largest = Math.max(0, ...rows.map(item => item.sizeBytes ?? 0))
    const filters = [
      { value: '', label: 'All', count: model.items.length },
      ...(
        [
          ['unlanded', 'Holds work'],
          ['in-use', 'In use'],
          ['ignored-files', 'Ignored files'],
          ['pictures', 'Pictures'],
          ['unreadable', 'Unreadable'],
          ['safe', 'Safe'],
        ] as const
      )
        .map(([value, label]) => ({ value, label, count: countReason(model.items, value) }))
        // A filter that would show nothing is noise; the one a link selected stays, so the URL still reads.
        .filter(option => !model.loaded || option.count > 0 || model.reason === option.value),
    ]
    // No count before the read lands: `All 0` claimed an empty installation while the panel was still reading it.
    const filterLabel = (option: { readonly label: string; readonly count: number }) =>
      model.loaded ? `${option.label} ${String(option.count)}` : option.label
    const listView = () =>
      few
        ? h.div
            .key('few')
            .attr('data-leftovers-few', '')
            .class(styles.few)
            .children(
              columnHeader(h, { narrowed, few }),
              h.div
                .class(styles.card)
                .attr('role', 'list')
                .attr('aria-label', 'What the clean-up does')
                .children(...rows.flatMap(item => rowView(h, model, item, { largest, few }))),
            )
        : [columnHeader(h, { narrowed, few }), ...groups.map(group => sectionView(h, model, group, largest))]

    return h.section
      .attr('data-panel-page', '')
      .attr('data-leftovers-panel', '')
      .attr('aria-label', 'Leftovers')
      .attr('aria-busy', String(!model.loaded || model.busy))
      .class(classes(panelClasses.page, styles.board))
      .on('keydown', ({ key, editable }) => keyOf(model, rows, key, editable))
      .children(
        PanelParts.header(h, {
          title: !narrowed ? 'Leftovers' : model.threadTitle === null ? 'Clean-up' : `Clean-up: ${model.threadTitle}`,
          // A clean-up's line under the title counts its items in words; a bare number beside a title says nothing.
          count: model.loaded && !narrowed ? model.items.length : undefined,
          actions: [
            Button(h, { props: { type: 'button', disabled: model.busy }, onPress: PanelMessage.Refreshed() })
              .attr('data-leftovers-action', 'refresh')
              .class(classes(buttonClasses.secondarySm, phoneTargets))
              .attr('aria-label', model.busy ? 'Scanning…' : 'Rescan')
              .children(h.span.attr('aria-hidden', 'true').class(iconMasks.refresh), model.busy ? 'Scanning…' : 'Rescan'),
          ],
        }),
        h.p
          .attr('data-leftovers-summary', '')
          .class(styles.summary)
          .children(
            model.loaded
              ? [
                  ...(narrowed
                    ? [
                        h.span
                          .key('plan')

                          .children(
                            [
                              `${TextKit.plural({ count: model.items.length, one: 'item' })}: ${CleanupPlan.summaryOf(model.items)}`,
                              CleanupPlan.creditOfAll(model.items),
                            ]
                              .filter(part => part !== null)
                              .join(' · '),
                          ),
                      ]
                    : [
                        h.span.key('decide').children(`${String(model.items.length - safe.length)} to decide`),
                        h.span
                          .key('free')
                          .children(` · ${TextKit.plural({ count: safe.length, one: 'safe copy', many: 'safe copies' })} · ${bytes(totalOf(safe))} free`),
                      ]),
                  model.asOf === 0
                    ? null
                    : h.span
                        .key('asof')
                        .class(classes(styles.sep, styles.asOf))
                        .children(
                          ` · ${narrowed ? 'checked' : 'read'} ${TextKit.age({ now: model.now, at: model.asOf, style: 'detail' })}${model.cached ? ' (cached)' : ''}`,
                        ),
                ]
              : 'Reading what the installation no longer needs…',
          ),
        model.error === '' ? [] : h.p.attr('role', 'alert').class(classes(settingsNote, inlineError)).children(model.error),
        model.notice === '' ? [] : h.p.attr('data-leftovers-notice', '').attr('role', 'status').class(settingsNote).children(model.notice),
        model.thread === ''
          ? []
          : h.div
              .attr('data-leftovers-thread', model.thread)
              .class(styles.filters)
              .children(
                h.span
                  .class(settingsNote)
                  .children(
                    waiting
                      ? 'What this thread leaves behind. Archive the thread to clean it up.'
                      : ready.length > 0
                        ? 'What this thread left behind. Nothing happens until you confirm.'
                        : 'Nothing left to confirm: what stays is kept for the reason it gives.',
                  ),
                ready.length > 0 &&
                  Button(h, {
                    props: { type: 'button', disabled: model.busy },
                    onPress: PanelMessage.AskedFor({ action: 'remove', ids: ready.map(item => item.id) }),
                  })
                    .attr('data-leftovers-action', 'clean-up')
                    .attr('data-tip', 'Shows exactly what will happen first; nothing runs until you confirm')
                    .class(classes(buttonClasses.primarySm, phoneTargets))
                    .children(
                      ready.length === model.items.length
                        ? `Clean up ${String(ready.length)}…`
                        : `Clean up ${String(ready.length)} of ${String(model.items.length)}…`,
                    ),
                Button(h, { props: { type: 'button' }, onPress: PanelMessage.ClearedThread() })
                  .attr('data-leftovers-action', 'clear-thread')
                  .class(classes(buttonClasses.secondarySm, phoneTargets))
                  .children('Leftovers from all threads'),
              ),
        !few &&
          h.input
            .attr('type', 'search')
            .attr('data-leftovers-search', '')
            .attr('aria-label', 'Search leftovers')
            .attr('placeholder', narrowed ? 'Search this clean-up' : 'Search copies')
            .attr('value', model.q)
            .class(styles.search)
            .on('input', ({ value }: { readonly value: string }) => PanelMessage.Typed({ value })),
        !few &&
          h.div.class(styles.filters).children(
            // The reasons sort the whole installation; a thread's few rows already read under what happens to them.
            (!narrowed || model.reason !== '') &&
              h.div.class(styles.segmented).children(
                PanelParts.segmented(h, {
                  label: 'Show',
                  value: model.reason,
                  marker: 'data-reason-filter',
                  options: filters.map(option => ({ value: option.value, label: filterLabel(option) })),
                  onPick: value => PanelMessage.PickedReason({ value }),
                }),
              ),
            h.div.class(styles.view).children(
              (!narrowed || model.reason !== '') &&
                h.span.class(styles.phoneOnly).children(
                  SelectField(h, {
                    key: 'leftovers-show',
                    props: {
                      id: 'leftovers-show',
                      label: 'Show',
                      // A select cannot show an empty value: All reads as `all`, which the reason filter takes as no filter.
                      value: model.reason === '' ? 'all' : model.reason,
                      options: filters.map(option => ({ value: option.value === '' ? 'all' : option.value, label: filterLabel(option) })),
                    },
                    onEmit: ({ value }) => PanelMessage.PickedReason({ value }),
                  }),
                ),
              SelectField(h, {
                key: 'leftovers-group',
                props: {
                  id: 'leftovers-group',
                  label: 'Group',
                  value: model.group,
                  options: Object.entries(groupLabels).map(([value, label]) => ({ value, label })),
                },
                onEmit: ({ value }) => PanelMessage.PickedGroup({ value }),
              }),
              SelectField(h, {
                key: 'leftovers-sort',
                props: {
                  id: 'leftovers-sort',
                  label: 'Sort',
                  value: model.sort,
                  options: Object.entries(sortLabels).map(([value, label]) => ({ value, label })),
                },
                onEmit: ({ value }) => PanelMessage.PickedSort({ value }),
              }),
            ),
          ),
        ...model.overBudget.map(remote =>
          h.p
            .key(`budget-${remote.gitDir}-${remote.remote}`)
            .attr('role', 'status')
            .attr('data-branch-budget', remote.remote)
            .class(classes(settingsNote, inlineError))
            .children(`${remote.remote} holds ${String(remote.branches)} branches, over the budget of ${String(remote.budget)}.`),
        ),
        !model.loaded
          ? [
              columnHeader(h, { narrowed, few: false }),
              // The skeleton keeps the loaded table's shape: the same header over cards of row-shaped bars, so the
              // list does not jump when the data lands.
              h.div
                .key('skeleton')
                .attr('role', 'status')
                .attr('aria-busy', 'true')
                .attr('aria-label', 'Reading leftovers')
                .class(styles.card)
                .children(
                  [...Array(6)].map((_, index) =>
                    h.div
                      .key(`skeleton-${String(index)}`)
                      .attr('data-leftover-skeleton', '')
                      .attr('aria-hidden', 'true')
                      .class(styles.skeletonRow)
                      .children(
                        h.span.class(`${styles.skeletonBar} ${styles.skeletonShort}`),
                        h.span.class(`${styles.skeletonBar} ${styles.skeletonMid}`),
                        h.span.class(`${styles.skeletonBar} ${styles.skeletonMid}`),
                        h.span.class(`${styles.skeletonBar} ${styles.skeletonShort} ${styles.skeletonWide}`),
                        h.span.class(`${styles.skeletonBar} ${styles.skeletonMid} ${styles.skeletonWide}`),
                        h.span.class(`${styles.skeletonBar} ${styles.skeletonShort} ${styles.skeletonWide}`),
                      ),
                  ),
                ),
            ]
          : rows.length === 0
            ? PanelParts.empty(h, {
                title: !empty ? 'No leftovers match.' : model.thread === '' ? 'Nothing left over.' : 'This thread has nothing to clean up.',
                text: empty ? undefined : 'Clear the filters to see the rest.',
                action: empty ? undefined : { label: 'Clear filters', onPress: PanelMessage.PickedReason({ value: '' }) },
              })
            : listView(),
        unread.length === 0
          ? []
          : h.div.children(
              ...unread.map(kind =>
                h.p
                  .key(kind.kind)
                  .attr('data-kind', kind.kind)
                  .attr('data-kind-state', kind.state)
                  .class(styles.note)
                  .children(`${kind.kind} · ${kind.state}${kind.message === null ? '' : `: ${kind.message}`}`),
              ),
            ),
        chosen.length === 0 ? [] : selectionBar(h, model, chosen),
        model.receipt === null ? [] : receiptView(h, model, model.receipt),
      )
  },
})

// `local`: opening reads this instance's `IslandParams` (its thread), never the panel's beside it.
export const LeftoversPanel = PanelNoDeps.pipe(
  Component.provide(
    [CopyPath.layer, OpenLeftovers.layer, LeaveThread.layer, LoadLeftovers.layer, InspectLeftovers.layer, PreviewLeftovers.layer, RunLeftovers.layer],
    { local: true },
  ),
)

export const LeftoversPanelEvents = IslandEvents

export default { component: LeftoversPanel, events: LeftoversPanelEvents } satisfies IslandModule
