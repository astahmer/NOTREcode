import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents } from '@notrecode/web-plugin'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { classes } from '@notrecode/web-plugin/design'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { describeError } from '@notrecode/web-plugin/errors'
import { gripGlyph } from '@notrecode/web-plugin/grip'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Link } from '@notrecode/web-plugin/link'
import { pageMenuItems } from '@notrecode/web-plugin/menu-items'
import { panelClasses, panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import { SelectField } from '@notrecode/web-plugin/select-field'
import { toasts } from '@notrecode/web-plugin/toast'
import { TextKit, wallSeconds } from '@notrecode/runtime-contracts/text'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { threadsSearch } from '@notrecode/threads/contracts'
import { Clock, Context, Effect, Layer, Option, Schema, Stream } from 'effect'
import {
  IntegrationEntry,
  integrationsList,
  integrationsRetry,
  LandingHistoryRow,
  LandingLogResult,
  LandingAttention,
  LandingQueueEntry,
  LandingStatus,
  OpenLandingLine,
  landingDrop,
  landingFleetSetup,
  landingHistory,
  landingLog,
  landingQueue,
  landingRequeue,
} from '../contracts.ts'

/**
 * The Landing list: one row per line, whatever its source, read top down the way the consumer works it — Landing now
 * (the lanes), Next (the line in order), Needs attention (a refusal its owner has to fix), Recent (what settled). A line
 * the gate saw several times is still one row: its attempts are marks on the row (GitHub's run attempts, Buildkite's
 * retries), oldest first, and the row opens into their history. A machine that failed the batch is never painted like
 * a refusal: it has its own amber mark and word, because the queue retries it and its owner has nothing to fix.
 *
 * Every row names its owner — the agent thread a `queued by=` event or the thread entry names — as a link that opens
 * the thread (Cmd/Ctrl-click: a background tab), and carries the writes its state allows: Requeue a settled fleet line,
 * Drop a waiting one (asked first), Retry a parked thread entry, and the gate Log of a refusal. With `source: 'all'` the
 * thread workspaces' own queue (`integrations.list`) joins the fleet's in the same sections; the Threads filter of the
 * Landing panel keeps that queue's full controls (reorder, cancel).
 */

const LandingSource = Schema.Literals(['all', 'fleet'])
type LandingSource = typeof LandingSource.Type

/** The other repositories' queues this installation names; a read answers them, so the panel offers them without a reload. */
const QueueNames = Schema.Array(Schema.String)

/** Whether a read that answers late is about the queue still shown; one that names no queue always is. */
const stale = (of: string | undefined, shown: string) => of !== undefined && of !== shown

/** The queue a command is about, as its args carry it: nothing for the fleet's own. */
const queueArg = { queue: Schema.optionalKey(Schema.String) }

/** The `queue` field of a command or a `landing.*` input: absent for the fleet's own queue. */
const named = (queue: string | undefined) => (queue === undefined || queue === '' ? {} : { queue })

const LinkIntentSchema = Schema.Literals(['current', 'newTab', 'split'])

/** An owner a `by=` names, resolved to the thread it is: its full id and its title. */
const Owner = Schema.Struct({ id: Schema.String, title: Schema.String })
const Owners = Schema.Record(Schema.String, Owner)

export const LandingFleetMessage = UiSchema.TaggedEnum({
  Loaded: {
    entries: Schema.Array(LandingQueueEntry),
    /** The stopped lines main does not have yet. */
    open: Schema.Array(OpenLandingLine),
    history: Schema.Array(LandingHistoryRow),
    threads: Schema.NullOr(Schema.Array(IntegrationEntry)),
    now: Schema.Number,
    names: Schema.optionalKey(QueueNames),
    of: Schema.optionalKey(Schema.String),
  },
  OwnersSeen: { owners: Owners },
  Setup: { queue: Schema.String, ledger: Schema.String, names: Schema.optionalKey(QueueNames), of: Schema.optionalKey(Schema.String) },
  Failed: { message: Schema.String, names: Schema.optionalKey(QueueNames), of: Schema.optionalKey(Schema.String) },
  /** Another queue picked: the fleet's own (`''`) or one of `names`. */
  PickedQueue: { name: Schema.String },
  Toggled: { key: Schema.String },
  ToggledCheck: { key: Schema.String },
  ToggledSection: { section: Schema.String },
  Refresh: {},
  Drafted: { field: Schema.Literals(['queue', 'ledger']), value: Schema.String },
  Save: {},
  Saved: {},
  SaveFailed: { message: Schema.String },
  CopySha: { sha: Schema.String },
  Copied: { sha: Schema.String, ok: Schema.Boolean },
  CopySetup: { text: Schema.String },
  SetupCopied: { text: Schema.String, ok: Schema.Boolean },
  Ticked: { now: Schema.Number },
  ToggledLog: { bookmark: Schema.String },
  LogLoaded: { bookmark: Schema.String, result: LandingLogResult },
  LogFailed: { bookmark: Schema.String, message: Schema.String },
  OpenedOwner: { by: Schema.String, intent: Schema.optionalKey(LinkIntentSchema) },
  Requeue: { bookmark: Schema.String },
  /** A refused line let go of: `landing.drop` records it as discarded, and the notice offers the way back. */
  Discard: { bookmark: Schema.String },
  AskedDrop: { bookmark: Schema.String },
  ConfirmedDrop: { bookmark: Schema.String },
  KeptLine: {},
  /** A stopped line's Drop pressed: its reason field opens, or closes again. */
  AskedReason: { seq: Schema.Int },
  DraftedReason: { value: Schema.String },
  ClosedStopped: { bookmark: Schema.String },
  RetryThread: { id: Schema.String },
  /** A plugin's entry on the owner thread (`MenuItem` on `thread.row`, "Open changes in viewer"): the page runs its command. */
  PickedEntry: { command: Schema.String, input: Schema.Record(Schema.String, Schema.Json) },
  /** A write answered: the panel reads the queue again and says what changed; `undo` is the line its Undo queues again. */
  Acted: { notice: Schema.String, undo: Schema.optionalKey(Schema.String) },
  ActFailed: { message: Schema.String },
})
type Msg = typeof LandingFleetMessage.Type

/** The verdict column's pieces, as whole classes: YumCSS class strings can collide, so a state never overrides another. */
const verdictBase = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 0.25,
  flex: 'none',
  alignSelf: 'center',
  minHeight: '24px',
  fontSize: 'xs',
  fontWeight: 'medium',
  fontVariantNumeric: 'tabular-nums',
  whiteSpace: 'nowrap',
} as const

const markBase = { display: 'inline-block', flex: 'none', width: '8px', height: '8px', borderRadius: 'xs', boxSizing: 'border-box' } as const

/**
 * The panel's pinned top rows, so the two never disagree: the filter bar `ui/landing.ts` draws (12 px over its 32 px
 * segmented control, 4 px under it; a touch pointer's control is 44 px) and the section head that pins right under it.
 * The list draws every row — nothing virtualizes it — so a head pins on its own, with no offset handoff to make.
 */
export const landingPin = { bar: '48px', touchBar: '60px' } as const

/** Every verdict keeps one label weight; only the colour says how the line ended, and only the sha is muted mono. */
const styles = {
  /** The panel is its own size container: rows follow the pane's width, not the window's. */
  page: css.class({ containerType: 'inline-size' }),
  verdictRunning: css.class(verdictBase, { color: 'accent-ink' }),
  verdictPushed: css.class(verdictBase, { color: 'success-ink' }),
  verdictRefused: css.class(verdictBase, { color: 'danger-ink' }),
  verdictHostFailed: css.class(verdictBase, { color: 'warning-ink' }),
  verdictSettled: css.class(verdictBase, { color: 'fg-muted' }),
  verdictPosition: css.class(verdictBase, { color: 'fg-muted', minWidth: '28px', justifyContent: 'flex-end' }),
  titleRow: css.class({ alignItems: 'center', flexWrap: 'wrap', rowGap: 0.5, columnGap: 0.5 }),
  refresh: css.class({
    flex: 'none',
    marginInlineStart: '2px',
    phone: { minHeight: '44px', minWidth: '44px' },
    touch: { minHeight: '44px', minWidth: '44px' },
    paneNarrow: { minHeight: '44px', minWidth: '44px', paddingInline: 0 },
  }),
  refreshFull: css.class({ paneNarrow: { display: 'none' } }),
  refreshCompact: css.class({ display: 'none', paneNarrow: { display: 'inline' } }),
  rowAlign: css.class({ justifyContent: 'center', minWidth: 0, boxSizing: 'border-box' }),
  /** One dense row for every state: a hairline above it, a hover tint, 40 px on a pointer and 44 on touch. */
  row: css.class({
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'stretch',
    gap: 0.25,
    minWidth: 0,
    minHeight: '40px',
    paddingBlock: 0.75,
    paddingInline: 1,
    transitionProperty: 'background-color',
    transitionDuration: 'fast',
    transitionTimingFunction: 'hover',
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
    '&[data-fleet-open]': { backgroundColor: 'bg-muted' },
    _hover: { backgroundColor: 'bg-hover' },
    phone: { minHeight: '44px' },
    touch: { minHeight: '44px' },
  }),
  body: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    width: '100%',
    maxWidth: '100%',
    minWidth: 0,
    alignSelf: 'stretch',
    boxSizing: 'border-box',
  }),
  head: css.class({
    display: 'flex',
    alignItems: 'center',
    alignSelf: 'stretch',
    justifyContent: 'space-between',
    gap: 1,
    width: '100%',
    minWidth: 0,
    boxSizing: 'border-box',
  }),
  /** The row's text cell: `min-width: 0` lets the bookmark shrink and truncate instead of widening the card. */
  name: css.class({ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0, flex: '1 1 0', overflow: 'hidden' }),
  /** One line, never wrapped: the full name shows where it fits, the middle-clipped form in a narrow dock, `data-tip` always. */
  bookmark: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    flex: '0 1 auto',
    minWidth: 0,
    maxWidth: '100%',
    overflow: 'hidden',
    fontFamily: 'mono',
    fontSize: 'md',
    fontWeight: 'medium',
    color: 'fg',
  }),
  /** A thread entry's name is its title: prose, not a branch. */
  title: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    flex: '0 1 auto',
    minWidth: 0,
    maxWidth: '100%',
    overflow: 'hidden',
    fontSize: 'md',
    fontWeight: 'medium',
    color: 'fg',
  }),
  bookmarkFull: css.class({
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    paneNarrow: { display: 'none' },
  }),
  /** One line in a narrow dock: the head shrinks (hard clip), the suffix with its ellipsis never does. */
  bookmarkShort: css.class({ display: 'none', minWidth: 0, maxWidth: '100%', whiteSpace: 'nowrap', paneNarrow: { display: 'inline-flex' } }),
  bookmarkHead: css.class({ minWidth: 0, overflow: 'hidden', whiteSpace: 'nowrap' }),
  bookmarkOnly: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  bookmarkTail: css.class({ flex: 'none', whiteSpace: 'nowrap' }),
  facts: css.class({
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    columnGap: 1,
    rowGap: 0.25,
    minWidth: 0,
    maxWidth: '100%',
    boxSizing: 'border-box',
    paddingInlineStart: '24px',
    paneNarrow: { paddingInlineStart: 0 },
  }),
  icon: css.class({ flex: 'none' }),
  iconNeutral: css.class({ color: 'fg-subtle' }),
  iconRunning: css.class({ color: 'accent-ink' }),
  iconPushed: css.class({ color: 'success-ink' }),
  iconRefused: css.class({ color: 'danger-ink' }),
  iconWarning: css.class({ color: 'warning-ink' }),
  factDot: css.class({ flex: 'none', fontFamily: 'mono', fontSize: 'xs', color: 'fg-subtle' }),
  /** A fact: its own text never wraps, the facts line wraps between facts only. */
  meta: css.class({
    flex: 'none',
    fontFamily: 'mono',
    fontSize: 'xs',
    color: 'fg-muted',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
  }),
  lane: css.class({
    flex: 'none',
    fontFamily: 'mono',
    fontSize: 'xs',
    color: 'fg-muted',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
  }),
  factGroup: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.5, flex: 'none' }),
  factGroupNarrowHidden: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.5, flex: 'none', paneNarrow: { display: 'none' } }),
  shaWrap: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.5, flex: 'none', minWidth: 0 }),
  sha: css.class({ fontFamily: 'mono', fontSize: 'xs', fontWeight: 'normal', color: 'fg-muted', whiteSpace: 'nowrap' }),
  copy: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: '20px',
    paddingInline: 0.25,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'accent-ink',
    font: 'inherit',
    fontFamily: 'mono',
    fontSize: 'xs',
    cursor: 'pointer',
    whiteSpace: 'nowrap',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-1px' },
    phone: { minHeight: '28px', minWidth: '44px' },
    touch: { minHeight: '28px', minWidth: '44px' },
  }),
  checkWrap: css.class({
    boxSizing: 'border-box',
    width: '100%',
    minWidth: 0,
    maxWidth: '100%',
    paddingInlineStart: '24px',
    paneNarrow: { paddingInlineStart: 0 },
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
  }),
  checkLine: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, width: '100%', minWidth: 0 }),
  check: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    flex: '1 1 0',
    minWidth: 0,
    boxSizing: 'border-box',
    margin: 0,
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    fontFamily: 'mono',
    fontSize: 'xs',
    lineHeight: 'tight',
    textAlign: 'left',
    cursor: 'pointer',
    // A full-width disclosure line: 340 px of hit area over 28 px, so the reason sits right under the metadata
    // instead of inside a 44 px box's empty padding (council r2 and r3: the blank read as a spacing bug).
    phone: { minHeight: '28px' },
    touch: { minHeight: '28px' },
  }),
  /** The closed check: two lines, wrapped, so the reason stays readable in a narrow dock. */
  checkClip: css.class({
    minWidth: 0,
    display: '-webkit-box',
    overflow: 'hidden',
    overflowWrap: 'anywhere',
    whiteSpace: 'normal',
    $raw: { WebkitLineClamp: '2', WebkitBoxOrient: 'vertical' },
  }),
  /** The opened check: the same line, wrapped, so the full failing test reads in place. */
  checkFull: css.class({ minWidth: 0, overflowWrap: 'anywhere', whiteSpace: 'normal' }),
  logWrap: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, width: '100%', minWidth: 0, maxWidth: '100%', boxSizing: 'border-box' }),
  logPath: css.class({ margin: 0, fontFamily: 'mono', fontSize: 'xs', color: 'fg-subtle', overflowWrap: 'anywhere' }),
  logName: css.class({ margin: 0, fontFamily: 'mono', fontSize: 'xs', color: 'fg-muted' }),
  log: css.class({
    margin: 0,
    width: '100%',
    minWidth: 0,
    maxWidth: '100%',
    boxSizing: 'border-box',
    maxHeight: '360px',
    overflow: 'auto',
    paddingBlock: 0.75,
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg-code',
    color: 'fg',
    fontFamily: 'mono',
    fontSize: 'xs',
    lineHeight: 'tight',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    userSelect: 'text',
  }),
  /**
   * A section's head: it pins under the panel's filter bar while its own rows pass, so the list always says which group
   * you are in. `top` is the bar's height (`landingPin`), the muted fill is the group tone the page uses, and the
   * z-index sits the head over the rows, which establish no stacking context of their own.
   */
  group: css.class({
    position: 'sticky',
    top: landingPin.bar,
    zIndex: 1,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 1,
    minHeight: '28px',
    paddingInline: 2,
    paddingBlock: 0.5,
    backgroundColor: 'bg-muted',
    color: 'fg-muted',
    fontSize: 'xs',
    fontWeight: 'medium',
    phone: { paddingInline: 1.5, top: landingPin.touchBar },
    touch: { top: landingPin.touchBar },
  }),
  groupToggle: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    flex: '1 1 auto',
    minWidth: 0,
    padding: 0,
    border: 'none',
    backgroundColor: 'transparent',
    color: 'inherit',
    font: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
  }),
  groupChevron: css.class({
    transitionProperty: 'transform',
    transitionDuration: 'fast',
    '[aria-expanded="false"] > &': { transform: 'rotate(-90deg)' },
  }),
  groupCount: css.class({ fontVariantNumeric: 'tabular-nums' }),
  /** The attempt marks: one small square per gate run, oldest first, so a line's history reads in one glance. */
  attempts: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.5, flex: 'none', margin: 0, padding: 0, listStyle: 'none' }),
  mark: css.class(markBase, { backgroundColor: 'fg-subtle' }),
  markPushed: css.class(markBase, { backgroundColor: 'success-ink' }),
  markRefused: css.class(markBase, { backgroundColor: 'danger-ink' }),
  /** A machine failure is hollow amber: the queue retried it, so it never reads as the owner's red. */
  markHost: css.class(markBase, { borderWidth: '1.5px', borderStyle: 'solid', borderColor: 'warning-ink' }),
  markRunning: css.class(markBase, { backgroundColor: 'accent-ink' }),
  markWaiting: css.class(markBase, { borderWidth: '1.5px', borderStyle: 'solid', borderColor: 'fg-subtle' }),
  attemptsToggle: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    flex: 'none',
    minHeight: '20px',
    paddingInline: 0.25,
    marginInlineStart: '-2px',
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontFamily: 'mono',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-1px' },
    phone: { minHeight: '28px' },
    touch: { minHeight: '28px' },
  }),
  /** The owner: the thread's title as a quiet link, its words truncated before the facts beside it. */
  owner: css.class({
    display: 'inline-block',
    flex: '0 1 auto',
    minWidth: 0,
    maxWidth: '24ch',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'xs',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { color: 'fg', textDecorationLine: 'underline' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
    paneNarrow: { maxWidth: '16ch' },
  }),
  ownerPlain: css.class({
    flex: '0 1 auto',
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: 'xs',
    color: 'fg-muted',
  }),
  source: css.class({
    flex: 'none',
    paddingInline: 0.5,
    borderRadius: 'sm',
    backgroundColor: 'bg-muted',
    color: 'fg-muted',
    fontSize: '2xs',
    fontWeight: 'medium',
    lineHeight: 'tight',
  }),
  /** The row's writes: quiet text buttons after the facts, never above the verdict. */
  actions: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 0.5, paddingInlineStart: '24px', paneNarrow: { paddingInlineStart: 0 } }),
  /**
   * Discard and the toast's Undo: a full 44 px target on a phone, where a refusal's action row is the whole reach area
   * (WCAG 2.5.8 asks 24, the owner's phone rule 44), without growing the pointer's dense row.
   */
  actionTap: css.class({
    phone: { minHeight: '44px', minWidth: '44px' },
    touch: { minHeight: '44px', minWidth: '44px' },
  }),
  /** What Discard does, in the one line the row says beside it: an action that changes a verdict says so. */
  actionHint: css.class({ flex: '1 1 100%', minWidth: 0, color: 'fg-muted', fontSize: 'xs' }),
  /** Why this refusal no longer needs attention, in the words `landing.queue` answered (`replaced by 3099`, `on main`). */
  attention: css.class({ flex: 'none', color: 'fg-muted', fontSize: 'xs', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }),
  /** The notice and its Undo, on one line: the toast's own shape, inside the panel that raised it. */
  noticeRow: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1, minWidth: 0 }),
  again: css.class({ fontSize: 'xs', color: 'danger-ink', fontWeight: 'medium', whiteSpace: 'nowrap' }),
  history: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    margin: 0,
    paddingInlineStart: '24px',
    listStyle: 'none',
    paneNarrow: { paddingInlineStart: 0 },
  }),
  historyRow: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.75,
    minWidth: 0,
    fontFamily: 'mono',
    fontSize: 'xs',
    color: 'fg-muted',
    fontVariantNumeric: 'tabular-nums',
  }),
  /** A stopped line's commit: its short sha, then the title wrapped whole, because the title is what the owner recognises. */
  stoppedCommit: css.class({ display: 'flex', alignItems: 'baseline', gap: 0.75, minWidth: 0, fontSize: 'xs', color: 'fg-muted' }),
  stoppedTitle: css.class({ minWidth: 0, overflowWrap: 'anywhere' }),
  stoppedNote: css.class({ margin: 0, paddingInlineStart: '24px', fontSize: 'xs', color: 'fg-muted', paneNarrow: { paddingInlineStart: 0 } }),
  reasonForm: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0, paddingInlineStart: '24px', paneNarrow: { paddingInlineStart: 0 } }),
  reasonInput: css.class({ flex: '1 1 auto', phone: { minHeight: '44px' }, touch: { minHeight: '44px' } }),
  historyText: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  setup: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5, maxWidth: '560px', minWidth: 0 }),
  setupActions: css.class({ display: 'flex', alignItems: 'center', gap: 1 }),
  hint: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75, minWidth: 0, maxWidth: '560px' }),
  commandRow: css.class({ display: 'flex', alignItems: 'flex-start', gap: 0.75, minWidth: 0 }),
  command: css.class({
    flex: '1 1 auto',
    minWidth: 0,
    margin: 0,
    paddingBlock: 0.75,
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg-code',
    color: 'fg-muted',
    fontFamily: 'mono',
    fontSize: 'xs',
    overflowWrap: 'anywhere',
    whiteSpace: 'pre-wrap',
  }),
  copyTap: css.class({
    flex: 'none',
    minHeight: '28px',
    minWidth: '28px',
    phone: { minHeight: '44px', minWidth: '44px' },
    touch: { minHeight: '44px', minWidth: '44px' },
  }),
}

/** One gate run of a line: what the ledger (or the thread entry) said about it. */
interface Attempt {
  readonly state: LandingStatus
  readonly at: string | null
  readonly atMs: number | null
  readonly gate: string | null
  readonly reds: ReadonlyArray<string>
  readonly firstRed: string | null
  readonly sha: string | null
  readonly gateMillis: number | null
  readonly lane: number | null
  readonly lander: string | null
  readonly detail: string | null
  /** A refusal's answer to whether it still needs attention; null on every other state and on a thread entry. */
  readonly attention: LandingAttention | null
}

type Section = 'now' | 'next' | 'attention' | 'recent'

/** One row: a fleet bookmark or a thread entry, with every attempt the panel knows, oldest first. */
interface Line {
  readonly key: string
  readonly source: 'fleet' | 'thread'
  readonly name: string
  /** The fleet bookmark the writes and the log name; null on a thread entry. */
  readonly bookmark: string | null
  /** The thread entry's id, for Retry; null on a fleet line. */
  readonly entry: string | null
  readonly state: LandingStatus
  readonly position: number | null
  readonly by: string | null
  readonly attempts: ReadonlyArray<Attempt>
  readonly current: Attempt
  /**
   * The queue's own answer on a refusal (`landing.queue` and `landing.history`, the rule in `landing-refusals.ts`): a
   * refusal that needs no attention leaves this section by itself, with the words that say why.
   */
  readonly attention: LandingAttention | null
}

/** The fields the failing-check line needs. */
interface CheckedRow {
  readonly state: LandingStatus
  readonly detail: string | null
  readonly gate: string | null
  readonly reds: ReadonlyArray<string>
  readonly firstRed: string | null
}

const openStates = new Set<LandingStatus>(['running', 'queued', 'held'])

/**
 * A line a person let go of: `landing.drop` on a refusal appends one `cancelled` record naming who, so the word on screen
 * is the person's own ("Discarded"), never the queue's `cancel` ("Dropped").
 */
const discardedOf = (detail: string | null): boolean => detail !== null && detail.startsWith('discarded by=')

const discardedLine = (line: Line): boolean => line.state === 'cancelled' && discardedOf(line.current.detail)

/** The panel only places rows: whether a refusal still belongs under Needs attention is the operation's answer. */
const needsAttention = (line: Line): boolean => line.attention?.needsAttention ?? true

const sectionOf = (line: Line): Section => {
  if (line.state === 'running') return 'now'
  if (line.state === 'queued' || line.state === 'held') return 'next'
  // A newer attempt answered it, main holds it, origin lost it, or nobody touched it for a day: nobody has to fix it.
  if (line.state === 'refused' || line.state === 'host-failed') return needsAttention(line) ? 'attention' : 'recent'
  return 'recent'
}

const sectionTitles = { now: 'Landing now', next: 'Next', stopped: 'Stopped, not on main', attention: 'Needs attention', recent: 'Recent' } satisfies Record<
  Section | 'stopped',
  string
>

/** The one word the right-hand column says for a line. */
const verdictOf = (line: Line, place: number): string => {
  if (discardedLine(line)) return 'Discarded'
  switch (line.state) {
    case 'running':
      return 'Landing'
    case 'pushed':
      return line.source === 'thread' ? 'Landed' : 'Pushed'
    case 'refused':
      return 'Refused'
    case 'host-failed':
      return 'Machine failed'
    case 'cancelled':
      return 'Dropped'
    case 'held':
      return `Held #${String(place)}`
    default:
      return `#${String(place)}`
  }
}

const glyphOf = (state: LandingStatus): readonly [string, string] => {
  switch (state) {
    case 'running':
      return [panelIcons.bolt, styles.iconRunning]
    case 'pushed':
      return [panelIcons.check, styles.iconPushed]
    case 'refused':
      return [panelIcons.xCircle, styles.iconRefused]
    case 'host-failed':
      return [panelIcons.box, styles.iconWarning]
    default:
      return [iconMasks.merge, styles.iconNeutral]
  }
}

/** One class per verdict, never two that set the same property: a YumCSS class string is not a cascade layer. */
const verdictClass = (state: LandingStatus): string => {
  switch (state) {
    case 'running':
      return styles.verdictRunning
    case 'pushed':
      return styles.verdictPushed
    case 'refused':
      return styles.verdictRefused
    case 'host-failed':
      return styles.verdictHostFailed
    case 'queued':
    case 'held':
      return styles.verdictPosition
    default:
      return styles.verdictSettled
  }
}

const markClass = (state: LandingStatus): string => {
  switch (state) {
    case 'pushed':
      return styles.markPushed
    case 'refused':
      return styles.markRefused
    case 'host-failed':
      return styles.markHost
    case 'running':
      return styles.markRunning
    case 'queued':
    case 'held':
      return styles.markWaiting
    default:
      return styles.mark
  }
}

const stateWords = {
  queued: 'queued',
  held: 'held',
  running: 'landing',
  pushed: 'pushed',
  refused: 'refused',
  'host-failed': 'machine failed',
  cancelled: 'dropped',
} satisfies Record<LandingStatus, string>

/** The word one attempt's own detail gives it (a discarded line is not the queue's `cancelled`). */
const attemptWord = (attempt: Attempt): string => (attempt.state === 'cancelled' && discardedOf(attempt.detail) ? 'discarded' : stateWords[attempt.state])

const clipAssertion = (text: string): string => {
  const line = text.split(' > ').at(-1) ?? text

  return line.length > 140 ? `${line.slice(0, 139)}…` : line
}

interface FailingCheck {
  readonly short: string
  readonly full: string
}

/** The failing check a refused line keeps inline: the gate, the other red gates and the first failure in plain words,
 * never a raw payload; a machine failure says what the machine did, never a gate. Opening it shows the whole first red. */
const failingCheck = (row: CheckedRow): FailingCheck => {
  if (row.state !== 'refused' && row.state !== 'host-failed') return { short: '', full: '' }
  const detail = row.detail?.trim() ?? ''
  if (row.state === 'host-failed') {
    const text = detail === '' ? 'The machine failed the batch.' : detail

    return { short: text, full: text }
  }
  const gate = row.gate ?? row.reds[0] ?? 'checks'
  const others = row.reds.filter(red => red !== gate)
  const also = others.length === 0 ? '' : ` (also ${others.join(', ')})`
  if (row.firstRed !== null) {
    return { short: `${gate} failed${also} — ${clipAssertion(row.firstRed)}`, full: `${gate} failed${also} — ${row.firstRed}` }
  }
  if (detail.startsWith('CONFLICTS')) {
    const conflicts = `Merge conflict — ${detail.slice('CONFLICTS'.length).trim()}`

    return { short: conflicts, full: conflicts }
  }
  if (detail === '') return { short: 'Refused, and the landing log carries no reason.', full: 'Refused, and the landing log carries no reason.' }
  if (detail.startsWith('NOT_PUSHED') || detail.includes('gate=') || detail.includes('first={'))
    return { short: `${gate} failed${also}`, full: `${gate} failed${also}` }

  return { short: detail, full: detail }
}

/** The earlier refusal this one repeats (same gate, same first red): its owner's fix did not take. */
const repeatOf = (line: Line): number | null => {
  const last = line.attempts.at(-1)
  if (last === undefined || last.state !== 'refused' || last.firstRed === null) return null
  const earlier = line.attempts
    .slice(0, -1)
    .findLastIndex(attempt => attempt.state === 'refused' && attempt.gate === last.gate && attempt.firstRed === last.firstRed)

  return earlier === -1 ? null : earlier + 1
}

/** The ledger's `YYYY-MM-DD HH:MM:SS` as a millisecond stamp in the reader's own zone. */
const ledgerTime = (at: string | null): number | null => {
  if (at === null || at === '') return null
  const parsed = Date.parse(at.replace(' ', 'T'))

  return Number.isNaN(parsed) ? null : parsed
}

const relativeTime = (atMs: number | null, now: number): string | null => {
  if (atMs === null) return null
  const minutes = Math.floor(Math.max(0, now - atMs) / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${String(minutes)}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${String(hours)}h ${String(minutes % 60).padStart(2, '0')}m ago`

  return TextKit.age({ now, at: atMs, style: 'detail' })
}

interface BookmarkParts {
  readonly head: string
  readonly tail: string
}

/** A long bookmark splits into a shrinking head and a fixed suffix so the distinguishing end stays visible. */
const bookmarkParts = (bookmark: string): BookmarkParts => {
  if (bookmark.length <= 12) return { head: bookmark, tail: '' }
  const tailLength = Math.min(9, Math.max(4, Math.floor(bookmark.length / 3)))

  return { head: bookmark.slice(0, bookmark.length - tailLength), tail: bookmark.slice(bookmark.length - tailLength) }
}

const shortSha = (sha: string): string => sha.slice(0, 7)

const jsonText = (value: string): string => value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')

/** The exact `notre config set` line for these two paths, safe to paste in a shell. */
const fleetCommand = (queue: string, ledger: string): string =>
  `notre config set integration-queue.fleet '${`{"queue":"${jsonText(queue)}","ledger":"${jsonText(ledger)}"}`.replaceAll("'", "'\\''")}'`

/** A gate log written as the JSON task record reads as its detail lines instead of escaped `\\n`. */
const LogRecord = Schema.Struct({ detail: Schema.String })
const decodeLogRecord = Schema.decodeUnknownOption(Schema.fromJsonString(LogRecord))
const prettyLog = (text: string): string => {
  const decoded = decodeLogRecord(text.trim())

  return Option.isSome(decoded) ? decoded.value.detail.trimEnd() : text.trimEnd()
}

const gateMillisOf = (detail: string | null): number | null => {
  if (detail === null) return null
  const match = /gate (?:(\d+)m)?(\d+)s\b/u.exec(detail)
  if (match?.[2] === undefined) return null
  const minutes = match[1] === undefined ? 0 : Number.parseInt(match[1], 10)

  return (minutes * 60 + Number.parseInt(match[2], 10)) * 1_000
}

/** `thread-6d23cd3a-…`, `thread-6d23cd3a` or `6d23cd3a`: the thread id or prefix a `by=` names; null for a person. */
const threadRef = (by: string): string | null => {
  const id = by.startsWith('thread-') ? by.slice('thread-'.length) : by

  return /^[0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?$/u.test(id) ? id : null
}

/** What the owner cell says: the thread's title once resolved, its short id until then, a person's own name. */
const ownerLabel = (by: string, owners: Readonly<Record<string, typeof Owner.Type>>): string => {
  const owner = owners[by]
  if (owner !== undefined) return owner.title === '' ? `thread ${owner.id.slice(0, 8)}` : owner.title
  const ref = threadRef(by)

  return ref === null ? by : `thread ${ref.slice(0, 8)}`
}

const queueAttempt = (entry: LandingQueueEntry): Attempt => ({
  state: entry.status,
  at: entry.since,
  atMs: ledgerTime(entry.since),
  gate: entry.gate,
  reds: entry.reds,
  firstRed: entry.firstRed,
  sha: entry.sha,
  gateMillis: gateMillisOf(entry.detail),
  lane: entry.lane,
  lander: entry.lander,
  detail: entry.detail,
  attention: entry.attention,
})

const historyAttempt = (row: LandingHistoryRow): Attempt => ({
  state: row.verdict,
  at: row.at,
  atMs: ledgerTime(row.at),
  gate: row.gate,
  reds: row.reds,
  firstRed: row.firstRed,
  sha: row.sha,
  gateMillis: row.gateSeconds === null ? null : row.gateSeconds * 1_000,
  lane: row.lane,
  lander: row.lander,
  detail: row.detail,
  attention: row.attention,
})

/** How many attempt marks a row keeps: the newest ones, enough to see a loop without crowding a 320 px row. */
const attemptLimit = 8

/**
 * A machine failure says nothing about the branch: a line keeps only its real attempts, unless a machine failure is all
 * it has.
 */
const branchAttempts = (attempts: ReadonlyArray<Attempt>): ReadonlyArray<Attempt> => {
  const real = attempts.filter(attempt => attempt.state !== 'host-failed')

  return real.length === 0 ? attempts : real
}

/** The fleet's lines: each bookmark once, its settled verdicts (oldest first) then its open entry, if any. */
const fleetLines = (input: { readonly entries: ReadonlyArray<LandingQueueEntry>; readonly history: ReadonlyArray<LandingHistoryRow> }): ReadonlyArray<Line> => {
  const settled = new Map<string, Array<LandingHistoryRow>>()
  for (const row of input.history.toReversed()) settled.set(row.bookmark, [...(settled.get(row.bookmark) ?? []), row])
  const lines = new Map<string, Line>()
  for (const entry of input.entries) {
    const past = (settled.get(entry.bookmark) ?? []).map(historyAttempt)
    const open = openStates.has(entry.status)
    // A file line the ledger already settled is that verdict, already in the history; a line it never saw waits.
    const attempts = branchAttempts(open ? [...past, queueAttempt(entry)] : past.length === 0 ? [queueAttempt(entry)] : past)
    const current = attempts.at(-1) ?? queueAttempt(entry)
    const line: Omit<Line, 'attention'> = {
      key: `fleet:${entry.bookmark}`,
      source: 'fleet',
      name: entry.bookmark,
      bookmark: entry.bookmark,
      entry: null,
      state: current.state,
      position: open ? entry.position : null,
      by: entry.by,
      attempts: attempts.slice(-attemptLimit),
      current,
    }
    lines.set(entry.bookmark, { ...line, attention: current.attention })
  }
  for (const [bookmark, rows] of settled) {
    if (lines.has(bookmark)) continue
    const attempts = branchAttempts(rows.map(historyAttempt))
    const current = attempts.at(-1)
    if (current === undefined) continue
    const line: Omit<Line, 'attention'> = {
      key: `fleet:${bookmark}`,
      source: 'fleet',
      name: bookmark,
      bookmark,
      entry: null,
      state: current.state,
      position: null,
      by: rows.at(-1)?.by ?? null,
      attempts: attempts.slice(-attemptLimit),
      current,
    }
    lines.set(bookmark, { ...line, attention: current.attention })
  }

  return [...lines.values()]
}

const threadState = (entry: IntegrationEntry): LandingStatus => {
  switch (entry.status) {
    case 'running':
      return 'running'
    case 'queued':
      return 'queued'
    case 'landed':
      return 'pushed'
    case 'cancelled':
    case 'skipped':
      return 'cancelled'
    default:
      return 'refused'
  }
}

const stamp = (millis: number): string => {
  const date = new Date(millis)
  const pad = (value: number) => String(value).padStart(2, '0')

  return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** A thread workspace's entry as a line: its thread is its owner and its name, its failed checks its reds. */
const threadLine = (entry: IntegrationEntry, owners: Readonly<Record<string, typeof Owner.Type>>, position: number | null): Line => {
  const state = threadState(entry)
  const atMs = entry.settledAt ?? entry.startedAt ?? entry.enqueuedAt
  const current: Attempt = {
    state,
    at: stamp(atMs),
    atMs,
    gate: entry.failedChecks[0] ?? null,
    reds: entry.failedChecks,
    firstRed: state === 'refused' && entry.status !== 'conflicted' ? (entry.note?.split('\n')[0] ?? null) : null,
    sha: null,
    gateMillis: entry.settledAt === null || entry.startedAt === null ? null : entry.settledAt - entry.startedAt,
    lane: null,
    lander: null,
    detail: entry.status === 'conflicted' ? `CONFLICTS ${entry.conflicts.join(' ')}` : entry.note,
    attention: null,
  }
  const owner = owners[entry.thread]

  return {
    key: `thread:${entry.id}`,
    source: 'thread',
    name: owner !== undefined && owner.title !== '' ? owner.title : (entry.description ?? `thread ${entry.thread.slice(0, 8)}`),
    bookmark: null,
    entry: entry.id,
    state,
    position,
    by: entry.thread,
    attempts: [current],
    current,
    attention: null,
  }
}

/** Every line of the sources this panel shows, each in its section and in the order a person reads it. */
const sectionsOf = (model: Model): ReadonlyArray<readonly [Section, ReadonlyArray<Line>]> => {
  const waiting = (model.threads ?? [])
    .filter(entry => entry.status === 'queued')
    .toSorted((left, right) => (left.order ?? left.enqueuedAt) - (right.order ?? right.enqueuedAt))
  const threads = (model.threads ?? []).map(entry => threadLine(entry, model.owners, entry.status === 'queued' ? waiting.indexOf(entry) + 1 : null))
  // Only a fleet line carries the queue's answer: a thread entry is its own queue's line, which the ledger never numbers.
  const lines = [...fleetLines({ entries: model.entries ?? [], history: model.history ?? [] }), ...threads]
  const newest = (left: Line, right: Line) => (right.current.atMs ?? 0) - (left.current.atMs ?? 0)
  const of = (section: Section) => lines.filter(line => sectionOf(line) === section)

  return [
    ['now', of('now').toSorted((left, right) => (left.current.lane ?? 0) - (right.current.lane ?? 0))],
    ['next', of('next').toSorted((left, right) => (left.position ?? 0) - (right.position ?? 0) || newest(right, left))],
    ['attention', of('attention').toSorted(newest)],
    ['recent', of('recent').toSorted(newest).slice(0, recentLimit)],
  ]
}

const recentLimit = 12

const logPanel = (h: Html.H<Msg>, input: { readonly bookmark: string; readonly log: LandingLogResult | undefined; readonly error: string }) => {
  if (input.error !== '') return h.p.class(panelClasses.error).attr('data-fleet-log-error', input.bookmark).children(input.error)
  if (input.log === undefined) return h.p.class(panelClasses.note).attr('data-fleet-log-loading', input.bookmark).children('Reading the log…')
  const log = input.log
  const file = log.files[0]
  const body = file === undefined ? '' : log.truncated ? `…\n${prettyLog(file.text)}` : prettyLog(file.text)

  return h.div
    .class(styles.logWrap)
    .attr('data-fleet-log-panel', input.bookmark)
    .children(
      file === undefined
        ? [
            log.note.trim() !== '' && h.pre.class(styles.log).attr('data-fleet-log-note', input.bookmark).children(log.note.trimEnd()),
            log.gateDir === null && log.note.trim() === '' && h.p.class(panelClasses.note).children('No log for this refusal.'),
          ]
        : [
            log.gateDir !== null &&
              h.p
                .class(styles.logPath)
                .attr('data-fleet-log-path', input.bookmark)
                .attr('data-tip', log.gateDir)
                .children(log.gateDir.split('/').at(-1) ?? log.gateDir),
            h.p.class(styles.logName).attr('data-fleet-log-file', file.name).children(file.name),
            h.pre.class(styles.log).children(body),
          ],
    )
}

/** What one attempt says in the history list and in its mark's tip. */
const attemptText = (attempt: Attempt, index: number, now: number): string =>
  [
    `#${String(index + 1)}`,
    attemptWord(attempt),
    attempt.state === 'refused' ? (attempt.gate ?? attempt.reds[0] ?? '') : '',
    attempt.state === 'host-failed' ? (attempt.detail ?? '') : '',
    attempt.gateMillis === null ? '' : TextKit.duration({ millis: attempt.gateMillis }),
    attempt.lander ?? '',
    relativeTime(attempt.atMs, now) ?? '',
  ]
    .filter(part => part !== '')
    .join(' · ')

const rowView = (h: Html.H<Msg>, input: { readonly line: Line; readonly place: number; readonly model: Model; readonly now: number }) => {
  const { line, place, model, now } = input
  const current = line.current
  const expanded = model.expanded.includes(line.key)
  const checkOpen = model.openChecks.includes(line.key)
  const logOpen = line.bookmark !== null && model.openLogs.includes(line.bookmark)
  const check = failingCheck({ state: line.state, detail: current.detail, gate: current.gate, reds: current.reds, firstRed: current.firstRed })
  const repeat = repeatOf(line)
  const [glyph, tone] = glyphOf(line.state)
  const elapsed = line.state === 'running' && current.atMs !== null ? TextKit.elapsed({ since: current.atMs, now }) : null
  const relative = line.state === 'running' ? null : relativeTime(current.atMs, now)
  const laneText = [current.lane === null ? '' : `lane ${String(current.lane)}`, current.lander ?? '', elapsed ?? ''].filter(part => part !== '').join(' · ')
  const gateText = line.state === 'pushed' && current.gateMillis !== null ? TextKit.duration({ millis: current.gateMillis }) : null
  const sha = line.state === 'pushed' ? current.sha : null
  const copied = sha !== null && model.copied === sha
  const bookmark = bookmarkParts(line.name)
  const dot = () => h.span.class(styles.factDot).attr('aria-hidden', 'true').children('·')
  const busy = model.busy === line.key
  const facts = [
    line.attempts.length > 1 || expanded
      ? h.button
          .attr('type', 'button')
          .attr('data-fleet-attempts', String(line.attempts.length))
          .attr('aria-expanded', expanded ? 'true' : 'false')
          .attr('aria-label', `${String(line.attempts.length)} attempts`)
          .class(styles.attemptsToggle)
          .on('click', () => LandingFleetMessage.Toggled({ key: line.key }))
          .children(
            h.ol
              .class(styles.attempts)
              .attr('aria-hidden', 'true')
              .children(
                ...line.attempts.map((attempt, index) =>
                  h.li
                    .class(markClass(attempt.state))
                    .attr('data-fleet-attempt', attempt.state)
                    .attr('data-tip', attemptText(attempt, index, now)),
                ),
              ),
            String(line.attempts.length),
          )
      : null,
    line.by === null
      ? null
      : (model.owners[line.by] ?? null) !== null || threadRef(line.by) !== null
        ? Link.on(
            h.button
              .attr('type', 'button')
              .attr('data-fleet-owner', line.by)
              .attr('data-tip', `Open ${ownerLabel(line.by, model.owners)}`)
              .class(styles.owner),
            { as: 'button', activate: intent => LandingFleetMessage.OpenedOwner({ by: line.by ?? '', intent }) },
          ).children(ownerLabel(line.by, model.owners))
        : h.span.class(styles.ownerPlain).attr('data-fleet-owner', line.by).children(line.by),
    relative === null
      ? null
      : h.span
          .class(styles.meta)
          .attr('data-fleet-meta', '')
          .attr('data-tip', current.at ?? '')
          .children(relative),
    laneText === ''
      ? null
      : h.span
          .class(line.state === 'running' ? styles.lane : classes(styles.lane, styles.factGroupNarrowHidden))
          .attr('data-fleet-lane', '')
          .attr('data-fleet-elapsed', elapsed ?? '')
          .children(laneText),
    gateText === null ? null : h.span.class(styles.meta).attr('data-fleet-gate', '').attr('data-tip', 'gate time').children(gateText),
    sha === null
      ? null
      : h.span
          .class(styles.shaWrap)
          .attr('data-fleet-sha', sha)
          .children(
            h.span.class(styles.sha).attr('data-tip', sha).children(shortSha(sha)),
            h.button
              .attr('type', 'button')
              .attr('data-fleet-copy', sha)
              .attr('aria-label', `Copy commit ${sha}`)
              .attr('data-tip', `Copy ${sha}`)
              .class(styles.copy)
              .on('click', () => LandingFleetMessage.CopySha({ sha }))
              .children(copied ? 'Copied' : 'Copy'),
          ),
  ].filter(fact => fact !== null)
  const requeue = line.source === 'fleet' && (line.state === 'refused' || line.state === 'host-failed' || line.state === 'cancelled')
  // A refusal nobody will fix is let go of rather than cancelled: the ledger keeps its verdicts and records who discarded it.
  // One that already left Needs attention offers nothing to discard: Requeue is what brings it back.
  const discard = line.source === 'fleet' && line.bookmark !== null && line.state === 'refused' && needsAttention(line)
  const drop = line.source === 'fleet' && (line.state === 'queued' || line.state === 'held')
  const retry = line.source === 'thread' && (line.state === 'refused' || line.state === 'cancelled')
  const log = line.bookmark !== null && line.state === 'refused'
  // The owner thread's entries other plugins add to a thread row (the code viewer's "Open changes in viewer"), as
  // buttons beside the line's own: a phone has no right click.
  const ownerThread = line.by === null ? null : (model.owners[line.by]?.id ?? (line.source === 'thread' ? line.by : null))
  const entries = ownerThread === null ? [] : pageMenuItems.entries({ menu: 'thread.row', facts: { threadId: ownerThread } })
  const action = (marker: string, label: string, message: Msg) =>
    Button(h, { props: { type: 'button', disabled: busy }, onPress: message })
      .attr('data-fleet-action', marker)
      .class(buttonClasses.ghostXs)
      .children(label)

  return h.li
    .class(styles.row, styles.rowAlign)
    .attr('data-fleet-row', line.name)
    .attr('data-fleet-key', line.key)
    .attr('data-fleet-source', line.source)
    .attr('data-fleet-state', line.state)
    .attr('data-fleet-open', expanded || logOpen || checkOpen ? '' : undefined)
    .children(
      h.div
        .class(styles.body)
        .attr('data-fleet-body', '')
        .children(
          h.div
            .class(styles.head)
            .attr('data-fleet-head', '')
            .children(
              h.div.class(styles.name).children(
                h.span.class(styles.icon, tone, glyph).attr('data-fleet-glyph', '').attr('aria-hidden', 'true'),
                h.span
                  .class(line.source === 'fleet' ? styles.bookmark : styles.title)
                  .attr('data-tip', line.name)
                  .children(
                    h.span.class(styles.bookmarkFull).attr('data-fleet-bookmark-full', '').children(line.name),
                    h.span
                      .class(styles.bookmarkShort)
                      .attr('data-fleet-bookmark-short', '')
                      .attr('aria-hidden', 'true')
                      .children(
                        h.span
                          .class(bookmark.tail === '' || line.source === 'thread' ? styles.bookmarkOnly : styles.bookmarkHead)
                          .attr('data-fleet-bookmark-head', '')
                          .children(line.source === 'thread' ? line.name : bookmark.head),
                        bookmark.tail !== '' &&
                          line.source === 'fleet' &&
                          h.span.class(styles.bookmarkTail).attr('data-fleet-bookmark-tail', '').children('…', bookmark.tail),
                      ),
                  ),
                model.source === 'all' &&
                  h.span
                    .class(styles.source)
                    .attr('data-fleet-source-chip', line.source)
                    .children(line.source === 'fleet' ? 'Fleet' : 'Thread'),
              ),
              h.span.class(verdictClass(line.state)).attr('data-fleet-verdict', '').children(verdictOf(line, place)),
            ),
          facts.length > 0 &&
            h.div
              .class(styles.facts)
              .attr('data-fleet-facts', '')
              .children(...facts.flatMap((fact, index) => (index === 0 ? [fact] : [h.span.class(styles.factGroup).children(dot(), fact)]))),
          check.short !== '' &&
            h.div.class(styles.checkWrap).children(
              h.div.class(styles.checkLine).children(
                !logOpen &&
                  h.button
                    .attr('type', 'button')
                    .attr('data-fleet-check', line.name)
                    .attr('aria-expanded', checkOpen ? 'true' : 'false')
                    .attr('data-tip', check.full)
                    .class(styles.check)
                    .on('click', () => LandingFleetMessage.ToggledCheck({ key: line.key }))
                    .children(h.span.class(checkOpen ? styles.checkFull : styles.checkClip).children(checkOpen ? check.full : check.short)),
              ),
              repeat !== null &&
                h.span
                  .class(styles.again)
                  .attr('data-fleet-repeat', String(repeat))
                  .children(`Same failure as attempt ${String(repeat)}`),
              line.attention?.reason != null &&
                h.span.class(styles.attention).attr('data-fleet-attention', line.attention.reason).children(line.attention.reason),
              logOpen &&
                line.bookmark !== null &&
                logPanel(h, { bookmark: line.bookmark, log: model.logs[line.bookmark], error: model.logErrors[line.bookmark] ?? '' }),
            ),
          expanded &&
            h.ol
              .class(styles.history)
              .attr('data-fleet-history', line.key)
              .children(
                ...line.attempts.map((attempt, index) =>
                  h.li
                    .class(styles.historyRow)
                    .attr('data-fleet-history-row', attempt.state)
                    .children(
                      h.span.class(markClass(attempt.state)).attr('aria-hidden', 'true'),
                      h.span.class(styles.historyText).children(attemptText(attempt, index, now)),
                    ),
                ),
              ),
          (requeue || discard || drop || retry || log || entries.length > 0) &&
            h.div
              .class(styles.actions)
              .attr('data-fleet-actions', '')
              .children(
                log &&
                  line.bookmark !== null &&
                  Button(h, { props: { type: 'button' }, onPress: LandingFleetMessage.ToggledLog({ bookmark: line.bookmark }) })
                    .attr('data-fleet-log', line.bookmark)
                    .attr('aria-expanded', logOpen ? 'true' : 'false')
                    .class(buttonClasses.ghostXs)
                    .children(logOpen ? 'Hide log' : 'Log'),
                requeue && line.bookmark !== null && action('requeue', 'Requeue', LandingFleetMessage.Requeue({ bookmark: line.bookmark })),
                discard &&
                  line.bookmark !== null &&
                  Button(h, { props: { type: 'button', disabled: busy }, onPress: LandingFleetMessage.Discard({ bookmark: line.bookmark }) })
                    .attr('data-fleet-action', 'discard')
                    .attr('data-tip', 'Discard: it leaves Needs attention, and Requeue queues it again')
                    .class(classes(buttonClasses.ghostXs, styles.actionTap))
                    .children('Discard'),
                drop && line.bookmark !== null && action('drop', 'Drop', LandingFleetMessage.AskedDrop({ bookmark: line.bookmark })),
                retry && line.entry !== null && action('retry', 'Retry', LandingFleetMessage.RetryThread({ id: line.entry })),
                ...entries.map(entry =>
                  Button(h, { props: { type: 'button' }, onPress: LandingFleetMessage.PickedEntry(pageMenuItems.runArgs(entry)) })
                    .key(entry.value)
                    .attr('data-fleet-entry', entry.value)
                    .class(buttonClasses.ghostXs)
                    .children(entry.label),
                ),
                discard &&
                  h.span.class(styles.actionHint).attr('data-fleet-discard-hint', '').children('Discard leaves Needs attention; Requeue queues it again.'),
              ),
        ),
    )
}

const stoppedWords = { cancelled: 'Cancelled', refused: 'Refused', 'host-failed': 'Machine failed' } satisfies Record<OpenLandingLine['state'], string>

/** One stopped line main does not have: its commits, who queued it, and the two ways out (Requeue, or Drop with a reason). */
const stoppedRow = (h: Html.H<Msg>, input: { readonly line: OpenLandingLine; readonly model: Model; readonly now: number }) => {
  const { line, model, now } = input
  const by = line.by
  const busy = model.busy !== ''
  const closing = model.closing === line.seq
  const relative = relativeTime(ledgerTime(line.stoppedAt), now)

  return h.li
    .class(styles.row, styles.rowAlign)
    .key(`stopped:${String(line.seq)}`)
    .attr('data-fleet-stopped', String(line.seq))
    .children(
      h.div.class(styles.body).children(
        h.div
          .class(styles.head)
          .children(
            h.div
              .class(styles.name)
              .children(
                h.span.class(styles.icon, styles.iconWarning, iconMasks.merge).attr('aria-hidden', 'true'),
                h.span.class(styles.bookmark).attr('data-tip', line.bookmark).children(line.bookmark),
              ),
            h.span.class(verdictClass(line.state)).children(stoppedWords[line.state]),
          ),
        h.div.class(styles.facts).children(
          by !== null &&
            (threadRef(by) !== null
              ? Link.on(
                  h.button
                    .attr('type', 'button')
                    .attr('data-fleet-owner', by)
                    .attr('data-tip', `Open ${ownerLabel(by, model.owners)}`)
                    .class(styles.owner),
                  { as: 'button', activate: intent => LandingFleetMessage.OpenedOwner({ by, intent }) },
                ).children(ownerLabel(by, model.owners))
              : h.span.class(styles.ownerPlain).children(by)),
          relative !== null && h.span.class(styles.meta).attr('data-tip', line.stoppedAt).children(relative),
        ),
        line.commits.length === 0
          ? h.p.class(styles.stoppedNote).children('Its commits are unknown: no branch names them any more.')
          : h.ul.class(styles.history).children(
              ...line.commits.map(commit =>
                h.li
                  .class(styles.stoppedCommit)
                  .attr('data-fleet-stopped-commit', commit.sha)
                  .children(
                    h.span.class(styles.sha).attr('data-tip', commit.sha).children(shortSha(commit.sha)),
                    h.span
                      .class(styles.stoppedTitle)
                      .children(commit.carriedBy === null ? commit.title : `${commit.title} (now in line ${String(commit.carriedBy)})`),
                  ),
              ),
            ),
        h.div.class(styles.actions).children(
          Button(h, { props: { type: 'button', disabled: busy }, onPress: LandingFleetMessage.Requeue({ bookmark: line.bookmark }) })
            .attr('data-fleet-action', 'requeue')
            .class(classes(buttonClasses.ghostXs, styles.actionTap))
            .children('Requeue'),
          Button(h, { props: { type: 'button', disabled: busy }, onPress: LandingFleetMessage.AskedReason({ seq: line.seq }) })
            .attr('data-fleet-action', 'drop')
            .attr('aria-expanded', closing ? 'true' : 'false')
            .class(classes(buttonClasses.ghostXs, styles.actionTap))
            .children(closing ? 'Keep' : 'Drop…'),
        ),
        closing &&
          h.form
            .class(styles.reasonForm)
            .attr('data-fleet-reason-form', String(line.seq))
            .on('submit', () => LandingFleetMessage.ClosedStopped({ bookmark: line.bookmark }), { preventDefault: true })
            .children(
              h.input
                .class(panelClasses.input, styles.reasonInput)
                .attr('type', 'text')
                .attr('data-fleet-reason', '')
                .attr('aria-label', `Why ${line.bookmark} is given up`)
                .attr('placeholder', 'Why this work is given up')
                .attr('maxlength', '400')
                .value(model.reason)
                .on('input', ({ value }) => LandingFleetMessage.DraftedReason({ value })),
              h.button
                .attr('type', 'submit')
                .attr('data-fleet-reason-send', '')
                .attr('disabled', busy || model.reason.trim() === '' ? '' : undefined)
                .class(buttonClasses.primarySm, styles.actionTap)
                .children('Drop'),
            ),
      ),
    )
}

const groupRow = (h: Html.H<Msg>, input: { readonly id: Section | 'stopped'; readonly count: number; readonly open: boolean }) =>
  h.li
    .class(styles.group)
    .attr('data-fleet-group', input.id)
    .children(
      h.button
        .attr('type', 'button')
        .attr('data-fleet-group-toggle', input.id)
        .attr('aria-expanded', String(input.open))
        .class(styles.groupToggle)
        .on('click', LandingFleetMessage.ToggledSection({ section: input.id }))
        .children(h.span.attr('aria-hidden', 'true').class(`${iconMasks.chevronDown} ${styles.groupChevron}`), h.span.children(sectionTitles[input.id])),
      h.span.class(styles.groupCount).children(String(input.count)),
    )

const Model = Schema.Struct({
  source: LandingSource,
  /** The queue shown: `''` is the fleet's own, else a name of `integration-queue.queues`. */
  repository: Schema.String,
  names: QueueNames,
  entries: Schema.NullOr(Schema.Array(LandingQueueEntry)),
  open: Schema.Array(OpenLandingLine),
  /** The stopped line whose reason is being written, by its number; null when none. */
  closing: Schema.NullOr(Schema.Int),
  reason: Schema.String,
  history: Schema.NullOr(Schema.Array(LandingHistoryRow)),
  threads: Schema.NullOr(Schema.Array(IntegrationEntry)),
  owners: Owners,
  error: Schema.String,
  notice: Schema.String,
  /** The line the notice's Undo puts back in the queue (`''` when the notice offers none). */
  undo: Schema.String,
  /** The line a write is in flight for; `''` when none. */
  busy: Schema.String,
  setup: Schema.NullOr(Schema.Struct({ queue: Schema.String, ledger: Schema.String })),
  setupError: Schema.String,
  saving: Schema.Boolean,
  /** Lines whose attempt history this instance opened. */
  expanded: Schema.Array(Schema.String),
  /** Lines whose failing check this instance opened whole. */
  openChecks: Schema.Array(Schema.String),
  /** Sections this instance folded shut. */
  collapsed: Schema.Array(Schema.String),
  now: Schema.Number,
  copied: Schema.String,
  copiedCommand: Schema.String,
  queue: Schema.String,
  ledger: Schema.String,
  openLogs: Schema.Array(Schema.String),
  logs: Schema.Record(Schema.String, LandingLogResult),
  logErrors: Schema.Record(Schema.String, Schema.String),
})
type Model = typeof Model.Type

const UnconfiguredError = Schema.Struct({ _tag: Schema.String, message: Schema.String })

const isUnconfigured = (error: unknown) => {
  const decoded = Schema.decodeUnknownOption(UnconfiguredError)(error)
  return Option.isSome(decoded) && decoded.value._tag === 'LandingQueueUnavailable' && decoded.value.message === 'the fleet landing queue is not configured'
}

/** How many settled verdicts one read asks for: enough for a day of attempts to group into their lines. */
const historyLimit = 120

/** How a sentence names the queue: `fleet`, or the repository's own name. */
const queueWord = (queue: string | undefined) => (queue === undefined || queue === '' ? 'fleet' : queue)

/** `landing.queue` plus `landing.history` (and `integrations.list` for All): what runs, waits and settled. */
const read = Effect.fn('landing lines read')(function* (
  client: Context.Service.Shape<typeof KernelClient>,
  input: { readonly threads: boolean; readonly queue?: string | undefined },
) {
  const withThreads = input.threads
  const [queue, threads, setup] = yield* Effect.all(
    [
      Effect.result(client.invoke(landingQueue, named(input.queue))),
      withThreads ? client.invoke(integrationsList, { limit: 200 }).pipe(Effect.orElseSucceed(() => null)) : Effect.succeed(null),
      client.invoke(landingFleetSetup, {}).pipe(Effect.orElseSucceed(() => ({ queue: '', ledger: '', queues: [] }))),
    ],
    { concurrency: 'unbounded' },
  )
  const answered = { names: [...setup.queues], of: input.queue ?? '' }

  if (queue._tag === 'Failure') {
    if (!isUnconfigured(queue.failure)) {
      return LandingFleetMessage.Failed({ message: `The ${queueWord(input.queue)} queue could not be read (${describeError(queue.failure)}).`, ...answered })
    }
    // With All, an unconfigured fleet still lists the thread workspaces' queue; the Fleet filter draws the setup form.
    if (withThreads && threads !== null)
      return LandingFleetMessage.Loaded({ entries: [], open: [], history: [], threads: [...threads], now: yield* Clock.currentTimeMillis, ...answered })

    return LandingFleetMessage.Setup({ queue: setup.queue, ledger: setup.ledger, ...answered })
  }
  const history = yield* Effect.result(client.invoke(landingHistory, { limit: historyLimit, ...named(input.queue) }))

  if (history._tag === 'Failure') {
    return LandingFleetMessage.Failed({ message: `The ${queueWord(input.queue)} queue could not be read (${describeError(history.failure)}).`, ...answered })
  }

  return LandingFleetMessage.Loaded({
    entries: [...queue.success.entries],
    open: [...queue.success.open],
    history: [...history.success.rows],
    threads: threads === null ? null : [...threads],
    now: yield* Clock.currentTimeMillis,
    ...answered,
  })
})

export class LoadLandingFleet extends Command.Service<LoadLandingFleet>()('landing-fleet/Load', {
  args: { threads: Schema.Boolean, ...queueArg },
  success: LandingFleetMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.map(KernelClient, client => (input: { readonly threads: boolean; readonly queue?: string | undefined }) => read(client, input)),
  )
}

/** Each `by=` that names a thread, resolved to its id and title through `threads.search` (an id or its unique prefix). */
export class LoadOwners extends Command.Service<LoadOwners>()('landing-fleet/Owners', {
  args: { refs: Schema.Array(Schema.String) },
  success: LandingFleetMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client =>
        ({ refs }: { readonly refs: ReadonlyArray<string> }) =>
          Effect.forEach(
            refs,
            by => {
              const ref = threadRef(by)
              if (ref === null) return Effect.succeed([])
              return client.invoke(threadsSearch, { query: ref, limit: 1, includeArchived: true }).pipe(
                Effect.map(found => {
                  const thread = found.hits[0]?.thread
                  return thread === undefined || !thread.id.startsWith(ref) ? [] : [[by, { id: thread.id, title: thread.title }] as const]
                }),
                Effect.orElseSucceed(() => []),
              )
            },
            { concurrency: 4 },
          ).pipe(Effect.map(pairs => LandingFleetMessage.OwnersSeen({ owners: Object.fromEntries(pairs.flat()) }))),
    ),
  )
}

export class SaveFleetSetup extends Command.Service<SaveFleetSetup>()('landing-fleet/Save', {
  args: { queue: Schema.String, ledger: Schema.String },
  success: LandingFleetMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ queue, ledger }) =>
        client
          .invokeById('config.set', {
            key: 'integration-queue.fleet',
            value: { queue: queue.trim(), ledger: ledger.trim() },
          })
          .pipe(
            Effect.match({
              onSuccess: () => LandingFleetMessage.Saved(),
              onFailure: error => LandingFleetMessage.SaveFailed({ message: describeError(error) }),
            }),
          )
    }),
  )
}

export class CopyFleetSha extends Command.Service<CopyFleetSha>()('landing-fleet/CopySha', {
  args: { sha: Schema.String },
  success: LandingFleetMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ sha }: { readonly sha: string }) => Effect.map(copyText(sha), ok => LandingFleetMessage.Copied({ sha, ok }))),
  )
}

export class CopyFleetCommand extends Command.Service<CopyFleetCommand>()('landing-fleet/CopyCommand', {
  args: { text: Schema.String },
  success: LandingFleetMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ text }: { readonly text: string }) => Effect.map(copyText(text), ok => LandingFleetMessage.SetupCopied({ text, ok }))),
  )
}

export class LoadFleetLog extends Command.Service<LoadFleetLog>()('landing-fleet/Log', {
  args: { bookmark: Schema.String, gate: Schema.String, ...queueArg },
  success: LandingFleetMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ bookmark, gate, queue }: { readonly bookmark: string; readonly gate: string; readonly queue?: string | undefined }) =>
        client.invoke(landingLog, { bookmark, ...(gate === '' ? {} : { gate }), ...named(queue) }).pipe(
          Effect.match({
            onSuccess: result => LandingFleetMessage.LogLoaded({ bookmark, result }),
            onFailure: error => LandingFleetMessage.LogFailed({ bookmark, message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `landing.requeue`: the line goes to the back of the queue under the owner that queued it last. */
export class RequeueFleetLine extends Command.Service<RequeueFleetLine>()('landing-fleet/Requeue', {
  args: { bookmark: Schema.String, ...queueArg },
  success: LandingFleetMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client =>
        ({ bookmark, queue }: { readonly bookmark: string; readonly queue?: string | undefined }) =>
          client.invoke(landingRequeue, { bookmark, ...named(queue) }).pipe(
            Effect.match({
              onSuccess: () => LandingFleetMessage.Acted({ notice: `Queued again: ${bookmark} waits at the back of the line.` }),
              onFailure: error => LandingFleetMessage.ActFailed({ message: describeError(error) }),
            }),
          ),
    ),
  )
}

/**
 * `landing.drop` on a refused line: one `cancelled` record naming who let it go, so the row leaves Needs attention with
 * its verdicts kept. Nothing is lost — Requeue (here, the toast's Undo, or the row's own button) queues it again.
 */
export class DiscardFleetLine extends Command.Service<DiscardFleetLine>()('landing-fleet/Discard', {
  args: { bookmark: Schema.String, ...queueArg },
  success: LandingFleetMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client =>
        ({ bookmark, queue }: { readonly bookmark: string; readonly queue?: string | undefined }) =>
          client.invoke(landingDrop, { bookmark, ...named(queue) }).pipe(
            Effect.tap(() => Effect.sync(() => toasts.show({ message: `Discarded ${bookmark}: it is out of Needs attention.` }))),
            Effect.match({
              onSuccess: () => LandingFleetMessage.Acted({ notice: `Discarded ${bookmark}: it is out of Needs attention.`, undo: bookmark }),
              onFailure: error => LandingFleetMessage.ActFailed({ message: describeError(error) }),
            }),
          ),
    ),
  )
}

/** Dropping a waiting line is the person's decision, asked in the page dialog. */
export class AskDropFleetLine extends Command.Service<AskDropFleetLine>()('landing-fleet/AskDrop', {
  args: { bookmark: Schema.String },
  success: LandingFleetMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      PageDialog,
      dialogs =>
        ({ bookmark }: { readonly bookmark: string }) =>
          askPerson<Msg>(dialogs, {
            plugin: 'integration-queue',
            title: `Drop ${bookmark}?`,
            body: 'It leaves the queue and nothing of it lands; Requeue puts it back at the end of the line.',
            confirmLabel: 'Drop the line',
            tone: 'danger',
            yes: LandingFleetMessage.ConfirmedDrop({ bookmark }),
            no: LandingFleetMessage.KeptLine(),
            busy: message => LandingFleetMessage.ActFailed({ message }),
          }),
    ),
  )
}

export class DropFleetLine extends Command.Service<DropFleetLine>()('landing-fleet/Drop', {
  args: { bookmark: Schema.String, ...queueArg },
  success: LandingFleetMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client =>
        ({ bookmark, queue }: { readonly bookmark: string; readonly queue?: string | undefined }) =>
          client.invoke(landingDrop, { bookmark, ...named(queue) }).pipe(
            Effect.match({
              onSuccess: () => LandingFleetMessage.Acted({ notice: `Dropped: ${bookmark} left the queue.` }),
              onFailure: error => LandingFleetMessage.ActFailed({ message: describeError(error) }),
            }),
          ),
    ),
  )
}

/** `landing.drop` with a reason: the work of a line that stopped is given up, so it leaves the list. */
export class CloseStoppedLine extends Command.Service<CloseStoppedLine>()('landing-fleet/CloseStopped', {
  args: { bookmark: Schema.String, reason: Schema.String, ...queueArg },
  success: LandingFleetMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client =>
        ({ bookmark, reason, queue }: { readonly bookmark: string; readonly reason: string; readonly queue?: string | undefined }) =>
          client.invoke(landingDrop, { bookmark, reason, ...named(queue) }).pipe(
            Effect.match({
              onSuccess: () => LandingFleetMessage.Acted({ notice: `Dropped ${bookmark}: ${reason}` }),
              onFailure: error => LandingFleetMessage.ActFailed({ message: describeError(error) }),
            }),
          ),
    ),
  )
}

/** `integrations.retry`: a parked or cancelled thread entry queues again at the back of its line. */
export class RetryThreadLine extends Command.Service<RetryThreadLine>()('landing-fleet/RetryThread', {
  args: { id: Schema.String },
  success: LandingFleetMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client =>
        ({ id }: { readonly id: string }) =>
          client.invoke(integrationsRetry, { id }).pipe(
            Effect.match({
              onSuccess: () => LandingFleetMessage.Acted({ notice: 'Queued again: the thread waits at the back of its line.' }),
              onFailure: error => LandingFleetMessage.ActFailed({ message: describeError(error) }),
            }),
          ),
    ),
  )
}

/** The owners a read named that the panel has not resolved yet. */
const unresolved = (
  model: Model,
  entries: ReadonlyArray<LandingQueueEntry>,
  open: ReadonlyArray<OpenLandingLine>,
  history: ReadonlyArray<LandingHistoryRow>,
  threads: ReadonlyArray<IntegrationEntry> | null,
) => [
  ...new Set(
    [...entries.map(entry => entry.by), ...open.map(line => line.by), ...history.map(row => row.by), ...(threads ?? []).map(entry => entry.thread)].filter(
      (by): by is string => by !== null && !(by in model.owners) && threadRef(by) !== null,
    ),
  ),
]

const Def = Html.component({
  name: 'FleetLandingQueue',
  props: Schema.Struct({ source: LandingSource }),
  model: Model,
  message: LandingFleetMessage,
  events: IslandEvents,
})

const toggled = (list: ReadonlyArray<string>, key: string): ReadonlyArray<string> => (list.includes(key) ? list.filter(each => each !== key) : [...list, key])

export const LandingFleetNoDeps = Def.make({
  init: $ =>
    $.set({
      source: $.props.source,
      repository: '',
      names: [],
      entries: null,
      open: [],
      closing: null,
      reason: '',
      history: null,
      threads: null,
      owners: {},
      error: '',
      notice: '',
      undo: '',
      busy: '',
      setup: null,
      setupError: '',
      saving: false,
      expanded: [],
      openChecks: [],
      collapsed: [],
      now: 0,
      copied: '',
      copiedCommand: '',
      queue: '',
      ledger: '',
      openLogs: [],
      logs: {},
      logErrors: {},
    }).run(LoadLandingFleet.make({ threads: $.props.source === 'all' })),
  subscriptions: $ => {
    const running = ($.model.entries ?? []).some(row => row.status === 'running') || ($.model.threads ?? []).some(entry => entry.status === 'running')

    return running ? [Subscription.make('tick', wallSeconds.pipe(Stream.map(now => LandingFleetMessage.Ticked({ now }))))] : []
  },
  update: {
    Loaded: ($, { entries, open, history, threads, now, names, of }) => {
      if (stale(of, $.model.repository)) return $
      const refs = unresolved($.model, entries, open, history, threads)
      const next = $.evolve({
        entries,
        open,
        ...(open.some(line => line.seq === $.model.closing) ? {} : { closing: null, reason: '' }),
        history,
        threads,
        now,
        names: names ?? $.model.names,
        error: '',
        busy: '',
        setup: null,
        setupError: '',
        saving: false,
        copied: '',
        copiedCommand: '',
        openLogs: [],
        logs: {},
        logErrors: {},
      })

      return refs.length === 0 ? next : next.run(LoadOwners.make({ refs }))
    },
    OwnersSeen: ($, { owners }) => $.evolve({ owners: { ...$.model.owners, ...owners } }),
    PickedQueue: ($, { name }) =>
      name === $.model.repository || $.model.busy !== ''
        ? $
        : $.evolve({
            repository: name,
            entries: null,
            open: [],
            closing: null,
            reason: '',
            history: null,
            error: '',
            notice: '',
            undo: '',
            busy: '',
            setup: null,
            expanded: [],
            openChecks: [],
            openLogs: [],
            logs: {},
            logErrors: {},
          }).run(LoadLandingFleet.make({ threads: $.model.source === 'all', ...named(name) })),
    Setup: ($, { queue, ledger, names, of }) =>
      stale(of, $.model.repository)
        ? $
        : $.evolve({
            names: names ?? $.model.names,
            entries: null,
            open: [],
            closing: null,
            reason: '',
            history: null,
            error: '',
            notice: '',
            undo: '',
            setup: { queue, ledger },
            setupError: '',
            saving: false,
            copied: '',
            copiedCommand: '',
            queue,
            ledger,
            openLogs: [],
            logs: {},
            logErrors: {},
          }),
    Failed: ($, { message, names, of }) =>
      stale(of, $.model.repository)
        ? $
        : $.evolve({ error: message, names: names ?? $.model.names, setup: null, saving: false, busy: '', copied: '', copiedCommand: '' }),
    Drafted: ($, { field, value }) =>
      $.model.setup === null
        ? $
        : $.evolve({
            setup: { ...$.model.setup, [field]: value },
            ...(field === 'queue' ? { queue: value } : { ledger: value }),
            setupError: '',
            copiedCommand: '',
          }),
    Save: $ =>
      $.model.setup === null
        ? $
        : $.evolve({ saving: true, setupError: '' }).run(SaveFleetSetup.make({ queue: $.model.setup.queue, ledger: $.model.setup.ledger })),
    Saved: $ =>
      $.evolve({ saving: false, setup: null, setupError: '' }).run(LoadLandingFleet.make({ threads: $.model.source === 'all', ...named($.model.repository) })),
    SaveFailed: ($, { message }) => $.evolve({ saving: false, setupError: message }),
    CopySha: ($, { sha }) => $.evolve({ copied: '' }).run(CopyFleetSha.make({ sha })),
    Copied: ($, { sha, ok }) => $.evolve({ copied: ok ? sha : '' }),
    CopySetup: ($, { text }) => $.evolve({ copiedCommand: '' }).run(CopyFleetCommand.make({ text })),
    SetupCopied: ($, { text, ok }) => $.evolve({ copiedCommand: ok ? text : '' }),
    Ticked: ($, { now }) => $.evolve({ now }),
    Toggled: ($, { key }) => $.evolve({ expanded: toggled($.model.expanded, key) }),
    ToggledCheck: ($, { key }) => $.evolve({ openChecks: toggled($.model.openChecks, key) }),
    ToggledSection: ($, { section }) => $.evolve({ collapsed: toggled($.model.collapsed, section) }),
    ToggledLog: ($, { bookmark }) => {
      const open = $.model.openLogs.includes(bookmark)
      const next = $.evolve({ openLogs: toggled($.model.openLogs, bookmark) })
      if (open || bookmark in $.model.logs || ($.model.logErrors[bookmark] ?? '') !== '') return next
      const line = fleetLines({ entries: $.model.entries ?? [], history: $.model.history ?? [] }).find(candidate => candidate.bookmark === bookmark)

      return next.run(LoadFleetLog.make({ bookmark, gate: line?.current.gate ?? '', ...named($.model.repository) }))
    },
    LogLoaded: ($, { bookmark, result }) => $.evolve({ logs: { ...$.model.logs, [bookmark]: result }, logErrors: { ...$.model.logErrors, [bookmark]: '' } }),
    LogFailed: ($, { bookmark, message }) => $.evolve({ logErrors: { ...$.model.logErrors, [bookmark]: message } }),
    OpenedOwner: ($, { by, intent }) => {
      const owner = $.model.owners[by]
      if (owner === undefined) return $

      return $.emit(IslandEvents.RunCommand(Link.command({ command: 'thread.open', input: { threadId: owner.id, title: owner.title } }, intent ?? 'current')))
    },
    PickedEntry: ($, { command, input }) => $.emit(IslandEvents.RunCommand({ command, input })),
    Requeue: ($, { bookmark }) =>
      $.model.busy !== ''
        ? $
        : $.evolve({ busy: `fleet:${bookmark}`, notice: '', undo: '' }).run(RequeueFleetLine.make({ bookmark, ...named($.model.repository) })),
    Discard: ($, { bookmark }) =>
      $.model.busy !== ''
        ? $
        : $.evolve({ busy: `fleet:${bookmark}`, notice: '', undo: '' }).run(DiscardFleetLine.make({ bookmark, ...named($.model.repository) })),
    AskedDrop: ($, { bookmark }) => ($.model.busy !== '' ? $ : $.evolve({ notice: '' }).run(AskDropFleetLine.make({ bookmark }))),
    ConfirmedDrop: ($, { bookmark }) => $.evolve({ busy: `fleet:${bookmark}` }).run(DropFleetLine.make({ bookmark, ...named($.model.repository) })),
    KeptLine: $ => $,
    AskedReason: ($, { seq }) => $.evolve({ closing: $.model.closing === seq ? null : seq, reason: '' }),
    DraftedReason: ($, { value }) => $.evolve({ reason: value }),
    ClosedStopped: ($, { bookmark }) =>
      $.model.busy !== '' || $.model.reason.trim() === ''
        ? $
        : $.evolve({ busy: `fleet:${bookmark}`, notice: '', undo: '' }).run(
            CloseStoppedLine.make({ bookmark, reason: $.model.reason.trim(), ...named($.model.repository) }),
          ),
    RetryThread: ($, { id }) => ($.model.busy !== '' ? $ : $.evolve({ busy: `thread:${id}`, notice: '' }).run(RetryThreadLine.make({ id }))),
    Acted: ($, { notice, undo }) =>
      $.evolve({ notice, undo: undo ?? '', error: '', busy: '' }).run(
        LoadLandingFleet.make({ threads: $.model.source === 'all', ...named($.model.repository) }),
      ),
    ActFailed: ($, { message }) => $.evolve({ busy: '', notice: message, undo: '' }),
    Refresh: $ =>
      $.evolve({ error: '', setupError: '', copied: '', notice: '', undo: '' }).run(
        LoadLandingFleet.make({ threads: $.model.source === 'all', ...named($.model.repository) }),
      ),
  },
  view: (h, model) => {
    const entries = model.entries
    const history = model.history
    const now = model.now === 0 ? WallClock.currentTimeMillis() : model.now
    const sections = entries === null || history === null ? [] : sectionsOf(model).filter(([, lines]) => lines.length > 0)
    const live = sections.filter(([name]) => name === 'now' || name === 'next').reduce((sum, [, lines]) => sum + lines.length, 0)
    const setup = model.setup
    const setupReady = setup !== null && setup.queue.trim() !== '' && setup.ledger.trim() !== '' && !model.saving
    const command = fleetCommand(
      model.queue.trim() === '' ? '/path/to/land-queue.txt' : model.queue.trim(),
      model.ledger.trim() === '' ? '/path/to/ledger.tsv' : model.ledger.trim(),
    )
    const commandBlock = (marker: string) =>
      h.div
        .class(styles.commandRow)
        .attr(marker, '')
        .children(
          h.code.class(styles.command).attr('data-fleet-command-text', '').children(command),
          Button(h, { props: { type: 'button' }, onPress: LandingFleetMessage.CopySetup({ text: command }) })
            .attr('aria-label', 'Copy command')
            .attr('data-fleet-copy-command', '')
            .attr('data-tip', model.copiedCommand === command ? 'Copied' : 'Copy')
            .class(classes(buttonClasses.ghostSm, styles.copyTap))
            .children(h.span.attr('aria-hidden', 'true').class(model.copiedCommand === command ? iconMasks.check : iconMasks.copy)),
        )
    const setupForm =
      setup === null
        ? []
        : h.div
            .attr('data-fleet-setup', '')
            .class(styles.setup)
            .children(
              h.label.class(panelClasses.field).children(
                'Queue file',
                h.input
                  .class(panelClasses.input)
                  .attr('type', 'text')
                  .attr('data-fleet-queue-input', '')
                  .attr('aria-label', 'Queue file')
                  .attr('autocomplete', 'off')
                  .attr('spellcheck', 'false')
                  .value(setup.queue)
                  .on('input', ({ value }) => LandingFleetMessage.Drafted({ field: 'queue', value })),
              ),
              h.label.class(panelClasses.field).children(
                'Log file',
                h.input
                  .class(panelClasses.input)
                  .attr('type', 'text')
                  .attr('data-fleet-ledger-input', '')
                  .attr('aria-label', 'Log file')
                  .attr('autocomplete', 'off')
                  .attr('spellcheck', 'false')
                  .value(setup.ledger)
                  .on('input', ({ value }) => LandingFleetMessage.Drafted({ field: 'ledger', value })),
              ),
              model.setupError === '' ? [] : h.p.attr('role', 'alert').attr('data-fleet-setup-error', '').class(panelClasses.error).children(model.setupError),
              commandBlock('data-fleet-setup-command'),
              h.div.class(styles.setupActions).children(
                h.button
                  .attr('type', 'button')
                  .attr('data-fleet-save', '')
                  .attr('disabled', setupReady ? undefined : '')
                  .attr('aria-busy', model.saving ? 'true' : 'false')
                  .class(buttonClasses.primarySm)
                  .on('click', LandingFleetMessage.Save())
                  .children('Save'),
              ),
            )
    return h.section
      .attr('data-panel-page', '')
      .class(panelClasses.pageLane, styles.page)
      .children(
        h.header
          .attr('data-panel-header', '')
          .class(panelClasses.header)
          .children(
            h.span.class(panelClasses.grip).attr('data-grip', 'tab').attr('aria-hidden', 'true').children(h.span.class(gripGlyph).attr('data-grip-glyph', '')),
            h.div.class(panelClasses.heading).children(
              h.div.class(panelClasses.titleRow, styles.titleRow).children(
                h.h1
                  .attr('data-panel-title', '')
                  .class(panelClasses.title)
                  .children(model.source === 'all' ? 'Landing queue' : model.repository === '' ? 'Fleet queue' : `${model.repository} queue`),
                entries !== null &&
                  h.span
                    .attr('data-panel-count', String(live))
                    .attr('data-tip', 'Landing now and next')
                    .attr('aria-label', `${String(live)} in the queue`)
                    .class(panelClasses.count)
                    .children(String(live)),
                (model.names.length > 0 || model.repository !== '') &&
                  SelectField(h, {
                    key: 'repository',
                    props: {
                      id: 'landing-queue-shown',
                      label: 'Landing queue shown',
                      value: model.repository,
                      // A write in flight answers with an Undo for the queue it was made on.
                      disabled: model.busy !== '',
                      // A queue taken out of the settings while it is shown stays named, so the select never reads as another one.
                      options: ['', ...new Set([...model.names, ...(model.repository === '' ? [] : [model.repository])])].map(name => ({
                        value: name,
                        label: name === '' ? 'Fleet' : name,
                      })),
                    },
                    onEmit: ({ value }) => LandingFleetMessage.PickedQueue({ name: value }),
                  }),
                h.button
                  .attr('type', 'button')
                  .attr('data-fleet-refresh', '')
                  .attr('aria-label', 'Refresh')
                  .attr('data-tip', 'Refresh')
                  .class(buttonClasses.secondarySm, styles.refresh)
                  .on('click', LandingFleetMessage.Refresh())
                  .children(
                    h.span.class(styles.refreshFull).children('Refresh'),
                    h.span.class(styles.refreshCompact).attr('aria-hidden', 'true').children('↻'),
                  ),
              ),
            ),
          ),
        model.notice === ''
          ? []
          : h.div
              .class(styles.noticeRow)
              .attr('data-fleet-notice-row', '')
              .children(
                h.p.attr('data-fleet-notice', '').attr('role', 'status').class(panelClasses.notice).children(model.notice),
                // The toast's Undo, where this panel can offer one: the write is one more ledger record, so requeueing is
                // the whole undo, and a person who reads past it still has the row's own Requeue.
                model.undo !== '' &&
                  Button(h, { props: { type: 'button', disabled: model.busy !== '' }, onPress: LandingFleetMessage.Requeue({ bookmark: model.undo }) })
                    .attr('data-fleet-undo', '')
                    .class(classes(buttonClasses.ghostXs, styles.actionTap))
                    .children('Undo'),
              ),
        setup !== null
          ? setupForm
          : model.error === ''
            ? entries === null || history === null
              ? PanelParts.loading(h, { label: 'Reading the landing queue', marker: 'data-fleet-loading' })
              : sections.length === 0 && model.open.length === 0
                ? PanelParts.empty(h, {
                    icon: iconMasks.merge,
                    marker: 'data-fleet-empty',
                    title: 'The queue is empty',
                    text: 'Nothing is queued to land yet.',
                  })
                : h.ul.class(panelClasses.list).children(
                    ...(model.open.length === 0
                      ? []
                      : [
                          groupRow(h, { id: 'stopped', count: model.open.length, open: !model.collapsed.includes('stopped') }),
                          ...(model.collapsed.includes('stopped') ? [] : model.open.map(line => stoppedRow(h, { line, model, now }))),
                        ]),
                    ...sections.flatMap(([name, lines]) => {
                      const open = !model.collapsed.includes(name)

                      return [
                        groupRow(h, { id: name, count: lines.length, open }),
                        ...(open ? lines.map((line, index) => rowView(h, { line, place: index + 1, model, now })) : []),
                      ]
                    }),
                  )
            : h.div.attr('data-fleet-error', '').children(
                PanelParts.error(h, {
                  message: model.error,
                  recovery:
                    model.repository === ''
                      ? 'Point this installation at the fleet’s queue files in Settings, then refresh.'
                      : `Check \`${model.repository}\` under \`integration-queue.queues\` in Settings, then refresh.`,
                  action: { label: 'Refresh', onPress: LandingFleetMessage.Refresh() },
                }),
                model.repository === '' && h.div.class(styles.hint).attr('data-fleet-hint', '').children(commandBlock('data-fleet-hint-command')),
              ),
      )
  },
})

export const LandingFleet = LandingFleetNoDeps.pipe(
  Component.provide(
    [
      LoadLandingFleet.layer,
      LoadOwners.layer,
      SaveFleetSetup.layer,
      CopyFleetSha.layer,
      CopyFleetCommand.layer,
      LoadFleetLog.layer,
      RequeueFleetLine.layer,
      DiscardFleetLine.layer,
      AskDropFleetLine.layer.pipe(Layer.provide(PageDialog.layer)),
      DropFleetLine.layer,
      CloseStoppedLine.layer,
      RetryThreadLine.layer,
    ],
    { local: true },
  ),
)
