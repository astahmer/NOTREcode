import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { Intent, KernelClient } from '@notrecode/web-plugin/client'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { classes, inlineError, phoneTargets, settingsNote } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { PanelParts, panelClasses } from '@notrecode/web-plugin/panel'
import { SelectField } from '@notrecode/web-plugin/select-field'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { Clock, Effect, Schema, Stream } from 'effect'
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
const reasons = ['', 'unlanded', 'in-use', 'ignored-files', 'unreadable', 'safe'] as const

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
    selected: PanelUrl.list,
    collapsed: PanelUrl.list,
  },
  defaults: { group: 'reason', sort: 'size', reason: '', kind: '', q: '', path: '', selected: [], collapsed: [] },
})

export const PanelMessage = UiSchema.TaggedEnum({
  Loaded: {
    items: Schema.Array(Leftover),
    kinds: Schema.Array(KindReport),
    overBudget: Schema.Array(OverBudget),
    asOf: Schema.Number,
    cached: Schema.Boolean,
    now: Schema.Number,
  },
  Failed: { message: Schema.String },
  ReadUrl: {
    group: Schema.String,
    sort: Schema.String,
    reason: Schema.String,
    kind: Schema.String,
    q: Schema.String,
    path: Schema.String,
    selected: Schema.Array(Schema.String),
    collapsed: Schema.Array(Schema.String),
  },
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
  Key: { key: Schema.String, editable: Schema.Boolean },
})

export class CopyPath extends Command.Service<CopyPath>()('leftovers/CopyPath', {
  args: { text: Schema.String },
  success: PanelMessage,
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ text }: { readonly text: string }) => Effect.map(copyText(text), () => PanelMessage.CopiedDone())))
}

export class LoadLeftovers extends Command.Service<LoadLeftovers>()('leftovers/Load', {
  args: { refresh: Schema.Boolean },
  success: PanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ refresh }: { readonly refresh: boolean }) =>
        Effect.gen(function* () {
          const answer = yield* client.invoke(leftoversList, { refresh })
          const now = yield* Clock.currentTimeMillis

          return PanelMessage.Loaded({
            items: [...answer.items],
            kinds: [...answer.kinds],
            overBudget: [...answer.overBudget],
            asOf: answer.asOf,
            cached: answer.cached,
            now,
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
  args: { id: Schema.String },
  success: PanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client.invoke(leftoversInspect, { ids: [id] }).pipe(
          Effect.match({
            onSuccess: ({ details }) => PanelMessage.LoadedDetail({ id, detail: details[0] ?? null }),
            onFailure: error => PanelMessage.Failed({ message: `What it holds could not be read (${describeError(error)}).` }),
          }),
        )
    }),
  )
}

export class PreviewLeftovers extends Command.Service<PreviewLeftovers>()('leftovers/Preview', {
  args: { action: LeftoverAction, ids: Schema.Array(Schema.String) },
  success: PanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ action, ids }: { readonly action: LeftoverAction; readonly ids: ReadonlyArray<string> }) =>
        client.invoke(leftoversPreview, { action, ids: [...ids] }).pipe(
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
  args: { action: LeftoverAction, ids: Schema.Array(Schema.String), token: Schema.String },
  success: PanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ action, ids, token }: { readonly action: LeftoverAction; readonly ids: ReadonlyArray<string>; readonly token: string }) =>
        Effect.gen(function* () {
          const confirm = true
          // One confirmed preview is one intent: pressing it twice, or a retry after a lost answer, acts once.
          const idempotencyKey = Intent.of(action, token === '' ? ids.join(',') : token)
          const asResults = (
            outcomes: ReadonlyArray<{ readonly id: string; readonly removed: boolean; readonly message: string }>,
          ): ReadonlyArray<ActionResult> => outcomes.map(outcome => ({ id: outcome.id, done: outcome.removed, message: outcome.message }))
          switch (action) {
            case 'remove': {
              const removed = yield* client.invoke(leftoversRemove, { ids: [...ids], confirm, expectedToken: token, idempotencyKey })
              return { results: asResults(removed.outcomes), freedBytes: removed.freedBytes }
            }
            case 'land':
              return yield* client
                .invoke(leftoversLand, { ids: [...ids], confirm, expectedToken: token, idempotencyKey })
                .pipe(Effect.map(({ results }) => ({ results, freedBytes: undefined })))
            case 'abandon':
              return yield* client
                .invoke(leftoversAbandon, { ids: [...ids], confirm, expectedToken: token, idempotencyKey })
                .pipe(Effect.map(({ results }) => ({ results, freedBytes: undefined })))
            case 'rescue':
              return yield* client
                .invoke(leftoversRescue, { ids: [...ids], confirm, expectedToken: token })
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
    gridTemplateColumns: rowColumns,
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
  row: css.class({
    boxSizing: 'border-box',
    display: 'grid',
    gridTemplateColumns: rowColumns,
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
      gridTemplateColumns: '28px minmax(0, 1fr) auto',
      gridTemplateAreas: '"check name actions" "check facts facts"',
      rowGap: 0.5,
      columnGap: 1,
      paddingInline: 1.5,
    },
    phone: {
      gridTemplateColumns: '28px minmax(0, 1fr) auto',
      gridTemplateAreas: '"check name actions" "check facts facts"',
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
  chevron: css.class({
    flex: 'none',
    fontSize: '3xs',
    transitionProperty: 'transform',
    transitionDuration: 'fast',
    transitionTimingFunction: 'out',
  }),
  chevronOpen: css.class({ transform: 'rotate(90deg)' }),
  nameLine: css.class({ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0, maxWidth: '100%' }),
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
  clip: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  receiptFoot: css.class({ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }),
  danger: css.class({ color: 'danger-ink' }),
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

const reasonGroupOrder = ['unlanded', 'in-use', 'ignored-files', 'unreadable', 'safe'] as const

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
  return Reasons.primary(item)
}

/** The section titles, GitHub's "Active" / "Stale" in this panel's words: what is at stake, then what is safe to remove. */
const sectionLabels = new Map<string, string>(
  Object.entries({
    unlanded: 'Holds work',
    'in-use': 'In use',
    'ignored-files': 'Holds ignored files',
    unreadable: 'Could not be read',
    safe: 'Safe to remove',
  }),
)

/** A kind as a person reads it beside the name. */
const kindLabels = new Map<string, string>(
  Object.entries({
    workspace: 'thread copy',
    'unlanded-thread': 'idle thread',
    'thread-output': 'thread output',
    'jj-workspace': 'jj workspace',
    'git-lock': 'git lock',
    process: 'process',
    run: 'run',
    artifact: 'artifact',
  }),
)

/** The one line that says what a copy holds: the holder first, then the work, then the files; nothing is a dash. */
const holdsOf = (item: Leftover): string => {
  const parts = [
    item.inUse === null || item.inUse === undefined ? null : `used by ${item.inUse.by}${item.inUse.pid === null ? '' : ` ${String(item.inUse.pid)}`}`,
    (item.commits ?? 0) === 0 ? null : TextKit.plural({ count: item.commits ?? 0, one: 'commit' }),
    (item.ignoredFiles ?? 0) === 0 ? null : TextKit.plural({ count: item.ignoredFiles ?? 0, one: 'ignored file' }),
    Reasons.of(item).includes('unreadable') ? 'not readable' : null,
    item.gone === true ? 'checkout gone' : null,
  ].filter((part): part is string => part !== null)
  if (parts.length === 0) return item.kind === 'thread-output' ? 'Archives and builds' : 'nothing'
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

/** The row's verb as a button: Remove is the danger one, with its icon; the others are quiet secondaries. */
const verbButton = (h: Html.H<typeof PanelMessage.Type>, model: typeof PanelModel.Type, item: Leftover, verb: LeftoverAction) =>
  verb === 'remove'
    ? Button(h, { props: { type: 'button', disabled: model.busy }, onPress: PanelMessage.AskedFor({ action: verb, ids: [item.id] }) })
        .attr('data-row-action', verb)
        .attr('aria-label', `Remove ${item.title}: ${verbConsequences.remove}; opens a preview first`)
        .attr('data-tip', `Remove… · ${verbConsequences.remove}`)
        .class(classes(buttonClasses.dangerGhost, phoneTargets))
        .children(h.span.attr('aria-hidden', 'true').class(iconMasks.trash), 'Remove')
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

const rowView = (h: Html.H<typeof PanelMessage.Type>, model: typeof PanelModel.Type, item: Leftover, largest: number) => {
  const reason = Reasons.primary(item)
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
      .class(styles.row)
      .children(
        h.div.class(styles.checkCell).children(
          h.input
            .attr('type', 'checkbox')
            .attr('data-select', item.id)
            .attr('aria-label', `Select ${item.title}`)
            .attr('checked', selected ? '' : undefined)
            .class(styles.check)
            .on('change', () => PanelMessage.ToggledSelect({ id: item.id })),
        ),
        h.div.class(styles.name).children(
          h.div.class(styles.nameLine).children(
            h.button
              .attr('type', 'button')
              .attr('data-leftover-title', item.id)
              .attr('data-tip', item.path ?? item.title)
              .attr('aria-expanded', open ? 'true' : 'false')
              .class(styles.chip)
              .on('click', () => PanelMessage.ToggledExpand({ id: open ? '' : item.id }))
              .children(
                h.span
                  .attr('aria-hidden', 'true')
                  .class(classes(styles.chevron, open ? styles.chevronOpen : false))
                  .children('▸'),
                h.span.class(styles.chipText).children(item.title),
              ),
            !(item.path === null || item.path === undefined) &&
              Button(h, { props: { type: 'button' }, onPress: PanelMessage.Copied({ text: item.path }) })
                .attr('data-row-action', 'copy-name')
                .attr('aria-label', `Copy the path of ${item.title}`)
                .attr('data-tip', 'Copy path')
                .class(classes(buttonClasses.iconSm, styles.copyIcon))
                .children(h.span.attr('aria-hidden', 'true').class(iconMasks.copy)),
          ),
          h.span
            .class(styles.where)
            .attr('data-tip', item.path ?? item.detail)
            .children(`${kindLabels.get(item.kind) ?? item.kind} · ${item.path ?? item.detail}`),
        ),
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

interface ReceiptRow {
  readonly key: string
  readonly title: string
  readonly ids: ReadonlyArray<string>
  readonly outcome: PreviewItem['outcome']
  readonly note: string | null
  readonly commits: number
  readonly files: number
  readonly bytes: number | null
}

/**
 * A receipt's rows, identical ones folded: a scan can list the same name forty times (`system-prompt.md`), and a sheet
 * that repeats it forty times says nothing a single `×40` does not. Only rows the sheet would draw the same fold, so a
 * blocked copy never disappears into a row that will act.
 */
const receiptRows = (items: ReadonlyArray<PreviewItem>, frees: boolean): ReadonlyArray<ReceiptRow> => {
  const folded = new Map<string, { readonly first: PreviewItem; readonly ids: Array<string>; readonly bytes: Array<number>; commits: number; files: number }>()
  for (const item of items) {
    const key = JSON.stringify([item.outcome, item.title, item.note ?? ''])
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
  }))
}

/** What one folded row holds, in the words a person needs: nothing for zero, so a `0 commits · 0 files` is never drawn. */
const holdsWords = (row: ReceiptRow): string =>
  [row.commits === 0 ? null : TextKit.plural({ count: row.commits, one: 'commit' }), row.files === 0 ? null : TextKit.plural({ count: row.files, one: 'file' })]
    .filter((part): part is string => part !== null)
    .join(' · ')

const receiptRowView = (h: Html.H<typeof PanelMessage.Type>, row: ReceiptRow) => {
  const holds = holdsWords(row)
  const freed = row.note ?? (row.bytes === null ? '' : `frees ${bytes(row.bytes)}`)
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
          h.span.class(styles.clip).children(row.title),
          row.ids.length !== 1 && [
            ' ',
            h.span
              .attr('data-receipt-repeated', String(row.ids.length))
              .class(panelClasses.chip)
              .children(`×${String(row.ids.length)}`),
          ],
        ),
      holds === '' ? h.span.class(styles.muted) : h.span.attr('data-receipt-holds', '').class(styles.muted).children(holds),
      freed === ''
        ? h.span.class(styles.note)
        : h.span
            .attr('data-receipt-freed', '')
            .class(row.outcome === 'blocked' ? styles.danger : styles.note)
            .children(freed),
    )
}

const receiptView = (h: Html.H<typeof PanelMessage.Type>, model: typeof PanelModel.Type, receipt: LeftoverPreview) => {
  const verb = { land: 'Land', abandon: 'Abandon', remove: 'Remove', rescue: 'Save files' }[receipt.action]
  const primary = {
    land: `Land ${String(receipt.counts.will)} commit${receipt.counts.will === 1 ? '' : 's'}`,
    abandon: `Abandon ${String(receipt.counts.will)} commit${receipt.counts.will === 1 ? '' : 's'}`,
    rescue: `Save ${String(receipt.counts.will)} file set${receipt.counts.will === 1 ? '' : 's'}`,
    remove: `Remove ${String(receipt.counts.will)} ${receipt.counts.will === 1 ? 'copy' : 'copies'}`,
  }[receipt.action]
  return h.div
    .attr('data-receipt', receipt.action)
    .attr('data-scroll-lock', '')
    .attr('role', 'region')
    .attr('aria-label', `${verb} receipt`)
    .class(styles.receipt)
    .children(
      h.div
        .class(styles.receiptHead)
        .children(
          h.h3.class(styles.receiptTitle).children(primary),
          h.span
            .class(styles.sectionMeta)
            .children(
              [
                receipt.bytes === null ? null : `frees ${bytes(receipt.bytes)}`,
                receipt.counts.blocked === 0 ? null : `${String(receipt.counts.blocked)} blocked`,
                receipt.counts.skipped === 0 ? null : `${String(receipt.counts.skipped)} already gone`,
              ]
                .filter((line): line is string => line !== null)
                .join(' · '),
            ),
        ),
      receipt.blocked === null ? [] : h.p.class(styles.blocked).children(receipt.blocked),
      h.div
        .class(styles.receiptList)
        .children(...receiptRows(receipt.items, receipt.action === 'remove' || receipt.action === 'rescue').map(row => receiptRowView(h, row))),
      receipt.action === 'abandon'
        ? h.p.class(styles.note).children('Reversible: the repository’s own operation log brings these commits back with Undo.')
        : [],
      receipt.action === 'remove'
        ? h.p.class(styles.note).children('Cannot be undone. A copy that still holds work cannot run this: land or abandon it first.')
        : [],
      receipt.action === 'rescue' ? h.p.class(styles.note).children('Copies the ignored files to the installation’s rescued folder, keeping their paths.') : [],
      h.div.class(styles.receiptFoot).children(
        Button(h, { props: { type: 'button', disabled: model.busy || receipt.counts.will === 0 }, onPress: PanelMessage.Confirmed() })
          .attr('data-receipt-run', receipt.action)
          .class(classes(receipt.action === 'remove' ? buttonClasses.danger : buttonClasses.secondarySm, phoneTargets))
          .children(receipt.counts.will === 0 ? 'Nothing to do' : primary),
        Button(h, { props: { type: 'button' }, onPress: PanelMessage.ClosedReceipt() })
          .attr('data-receipt-cancel', '')
          .class(classes(buttonClasses.ghostSm, phoneTargets))
          .children('Cancel'),
        h.span.class(styles.spacer).children(h.span.class(styles.note).children('Esc closes this')),
      ),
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
const columnHeader = (h: Html.H<typeof PanelMessage.Type>) =>
  h.div
    .key('columns')
    .attr('data-leftovers-columns', '')
    .class(styles.headRow)
    .attr('aria-hidden', 'true')
    .children(
      h.span.children(''),
      h.span.children('Copy'),
      h.span.children('Updated'),
      h.span.children('Holds'),
      h.span.class(styles.end).children('Size'),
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
            ...group.items.flatMap(item => rowView(h, model, item, largest)),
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
      return model.expanded === '' ? undefined : PanelMessage.ToggledSelect({ id: model.expanded })
    case 'a':
      return PanelMessage.SelectGroup({ ids: rows.map(item => item.id) })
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
      selected: [],
      collapsed: [],
      expanded: '',
      allFiles: '',
      details: {},
      receipt: null,
      results: [],
    }).run(
      url.load(values => PanelMessage.ReadUrl(values)),
      LoadLeftovers.make({ refresh: false }),
    ),
  update: {
    Loaded: ($, { items, kinds, overBudget, asOf, cached, now }) =>
      $.evolve({ items, kinds, overBudget, asOf, cached, now, loaded: true, busy: false, error: '' }),
    Failed: ($, { message }) => $.evolve({ error: message, busy: false }),
    ReadUrl: ($, values) =>
      $.evolve({
        group: oneOf(groups, values.group, 'reason'),
        sort: oneOf(sorts, values.sort, 'size'),
        reason: oneOf(reasons, values.reason, ''),
        kind: values.kind,
        q: values.q,
        path: values.path,
        selected: [...values.selected],
        collapsed: [...values.collapsed],
      }),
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
          freedBytes === undefined ? '' : `Freed ${bytes(freedBytes)}.`,
        ]
          .filter(part => part !== '')
          .join(' '),
      }).run(LoadLeftovers.make({ refresh: true })),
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
      return $.evolve({ expanded: id, busy: true }).run(InspectLeftovers.make({ id }))
    },
    ShowedAllFiles: ($, { id }) => $.evolve({ allFiles: id }),
    Asked: ($, { action }) => {
      const chosen = chosenOf($.model).map(item => item.id)
      const ids = chosen.length > 0 ? chosen : $.model.expanded === '' ? [] : [$.model.expanded]
      if (ids.length === 0) return $.evolve({ notice: 'Select a copy first, or open one.' })
      return $.evolve({ busy: true, notice: '' }).run(PreviewLeftovers.make({ action, ids }))
    },
    AskedFor: ($, { action, ids }) =>
      ids.length === 0 ? $.evolve({}) : $.evolve({ busy: true, notice: '' }).run(PreviewLeftovers.make({ action, ids: [...ids] })),
    Confirmed: $ => {
      const receipt = $.model.receipt
      if (receipt === null) return $.evolve({ busy: false })
      const ids = receipt.items.filter(item => item.outcome === 'will').map(item => item.id)
      return $.evolve({ busy: true }).run(RunLeftovers.make({ action: receipt.action, ids, token: receipt.token }))
    },
    ClosedReceipt: $ => $.evolve({ receipt: null, busy: false }),
    Refreshed: $ => $.evolve({ busy: true, error: '' }).run(LoadLeftovers.make({ refresh: true })),
    Copied: ($, { text }) => $.evolve({ notice: '' }).run(CopyPath.make({ text })),
    CopiedDone: $ => $.evolve({ notice: 'Path copied.' }),
    Key: $ => $.evolve({}),
  },
  subscriptions: () => [Subscription.make('leftoversUrl', url.changes.pipe(Stream.map(values => PanelMessage.ReadUrl(values))))],
  view: (h, model) => {
    const rows = sorted(model, visible(model))
    const chosen = chosenOf(model)
    const groups = groupsOf(model, rows)
    const safe = model.items.filter(item => Reasons.of(item).length === 0)
    const unread = model.kinds.filter(kind => kind.state !== 'ok')
    const empty = model.q === '' && model.reason === ''
    const largest = Math.max(0, ...rows.map(item => item.sizeBytes ?? 0))
    const filters = [
      { value: '', label: 'All', count: model.items.length },
      ...(
        [
          ['unlanded', 'Holds work'],
          ['in-use', 'In use'],
          ['ignored-files', 'Ignored files'],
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
    return h.section
      .attr('data-panel-page', '')
      .attr('data-leftovers-panel', '')
      .attr('aria-label', 'Leftovers')
      .attr('aria-busy', String(!model.loaded || model.busy))
      .class(classes(panelClasses.page, styles.board))
      .on('keydown', ({ key, editable }) => keyOf(model, rows, key, editable))
      .children(
        PanelParts.header(h, {
          title: 'Leftovers',
          count: model.loaded ? model.items.length : undefined,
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
                  h.span.key('decide').children(`${String(model.items.length - safe.length)} to decide`),
                  h.span
                    .key('free')
                    .children(` · ${TextKit.plural({ count: safe.length, one: 'safe copy', many: 'safe copies' })} · ${bytes(totalOf(safe))} free`),
                  model.asOf === 0
                    ? null
                    : h.span
                        .key('asof')
                        .class(classes(styles.sep, styles.asOf))
                        .children(` · read ${TextKit.age({ now: model.now, at: model.asOf, style: 'detail' })}${model.cached ? ' (cached)' : ''}`),
                ]
              : 'Reading what the installation no longer needs…',
          ),
        model.error === '' ? [] : h.p.attr('role', 'alert').class(classes(settingsNote, inlineError)).children(model.error),
        model.notice === '' ? [] : h.p.attr('data-leftovers-notice', '').attr('role', 'status').class(settingsNote).children(model.notice),
        h.input
          .attr('type', 'search')
          .attr('data-leftovers-search', '')
          .attr('aria-label', 'Search leftovers')
          .attr('placeholder', 'Search copies')
          .attr('value', model.q)
          .class(styles.search)
          .on('input', ({ value }: { readonly value: string }) => PanelMessage.Typed({ value })),
        h.div.class(styles.filters).children(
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
              columnHeader(h),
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
                title: empty ? 'Nothing left over.' : 'No leftovers match.',
                text: empty ? undefined : 'Clear the filters to see the rest.',
                action: empty ? undefined : { label: 'Clear filters', onPress: PanelMessage.PickedReason({ value: '' }) },
              })
            : [columnHeader(h), ...groups.map(group => sectionView(h, model, group, largest))],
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

export const LeftoversPanel = PanelNoDeps.pipe(
  Component.provide([CopyPath.layer, LoadLeftovers.layer, InspectLeftovers.layer, PreviewLeftovers.layer, RunLeftovers.layer]),
)

export const LeftoversPanelEvents = IslandEvents

export default { component: LeftoversPanel, events: LeftoversPanelEvents } satisfies IslandModule
