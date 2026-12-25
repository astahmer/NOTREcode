import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { makeRowKey, IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { classes, phoneTargets, truncate } from '@notrecode/web-plugin/design'
import { hoverIntent, LeftAt } from '@notrecode/web-plugin/hover-intent'
import { HoveredRow, waitingWords } from '@notrecode/web-plugin/hovered-row'
import { providerIcon } from '@notrecode/web-plugin/provider-icon'
import { Clock, Effect, Option, Schema, Stream } from 'effect'
import { TurnChild } from '../contracts.ts'
import { SubagentLabels } from './subagent-labels.ts'
import { ThreadSubagentsSource } from './thread-subagents-source.ts'

/**
 * A working thread's subagents under its row in the thread list (`thread.row.children`), as dshfiles lists them under an
 * active thread (owner 2026-12-11): one line each, newest first, laid out as the design's compact child row (owner
 * 2026-12-18): a running dot, the name, the model's mark and name, and its age as the thread rows give theirs. The
 * head of the row's opened Subagents list (owner 2026-12-17): the list draws it only while its chevron is open, and pages
 * the settled ones after it, so this island keeps to the running ones and has no pager of its own. A delegated child opens
 * its own thread; a CLI subagent (Claude Code's own `Agent` call) opens the parent thread, where its call is a row.
 *
 * Its rows are the thread's running ones from the page's one subagents source (`thread-subagents-source.ts`), the
 * answer the Subagents card and the composer's banner draw too (owner 2026-12-20: the row flickered between none and
 * five while the card never did). It follows the thread only while it is active (`active` param: a turn works or it has
 * a subagent), through the page's one `delegation.subagentsWatch` (S9: a read, a run watch, a message watch and a poll
 * per row made a quiet page 356 calls in 5 min), and draws the kept answer at once on each mount, so a row the list
 * re-arranges never blinks or reads again; an idle row draws nothing and follows nothing.
 *
 * One parked on a wake, a person or its background jobs is live but does not work: its thread is the list's to place, as
 * any waiting thread (owner 2026-12-23), and it is a line here only with no thread of its own. The island tells the list
 * which threads it draws (`RowsDrawn`), so the list draws any other busy subagent itself: none is missing while this
 * answer is late, and none is drawn twice. A line has no text tooltip: it asks for the list's own hover card and row menu
 * (`RowHovered`, `RowMenuAsked`), as every other row (owner 2026-12-23).
 */

export const RowSubagentsMessage = UiSchema.TaggedEnum({
  Loaded: {
    threadId: Schema.String,
    working: Schema.Boolean,
    rows: Schema.Array(TurnChild),
    now: Schema.Number,
    /** The list row's key this item sits under, in a list about projects; absent otherwise. */
    rowKey: Schema.optionalKey(Schema.String),
  },
  Tick: { now: Schema.Number },
  Pressed: { id: Schema.String },
  /** The pointer or keyboard focus came onto a line, or left it. */
  Pointed: { id: Schema.String },
  Left: { id: Schema.String, at: LeftAt },
  MenuAsked: { id: Schema.String, x: Schema.Number, y: Schema.Number },
})

/** The row's thread and whether it works, with the answer the page already holds for it: drawn before anything answers. */
export class RecallRowSubagents extends Command.Service<RecallRowSubagents>()('row-subagents/Recall', { args: {}, success: RowSubagentsMessage }) {
  /** What a row mounted with these params draws first: an idle row recalls nothing, as it follows nothing. */
  static readonly recall = (input: { readonly threadId: string; readonly working: boolean; readonly now: number; readonly rowKey?: string }) =>
    RowSubagentsMessage.Loaded({
      threadId: input.threadId,
      working: input.working,
      rows: input.working ? Option.match(ThreadSubagentsSource.kept(input.threadId), { onNone: () => [], onSome: kept => kept.rows }) : [],
      now: input.now,
      ...(input.rowKey === undefined ? {} : { rowKey: input.rowKey }),
    })

  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams
      const threadId = params.threadId ?? ''
      // A thread whose own turn is idle while its subagents work still lists them (owner 2026-12-14).
      const working = params['active'] === 'true'
      const rowKey = params.rowKey

      return () =>
        Effect.map(Clock.currentTimeMillis, now => RecallRowSubagents.recall({ threadId, working, now, ...(rowKey === undefined ? {} : { rowKey }) }))
    }),
  )
}

const follow = (threadId: string) =>
  ThreadSubagentsSource.follow(threadId).pipe(
    Stream.mapEffect(answer => Effect.map(Clock.currentTimeMillis, now => RowSubagentsMessage.Loaded({ threadId, working: true, rows: answer.rows, now }))),
  )

/** The age reads in minutes: a tick every 10 s turns `now` into `1m` on time without drawing each second. */
const ticks = Stream.tick('10 seconds').pipe(Stream.mapEffect(() => Effect.map(Clock.currentTimeMillis, now => RowSubagentsMessage.Tick({ now }))))

/** Newest first: the subagent a person just started sits at the top. */
const ordered = (rows: ReadonlyArray<TurnChild>) => rows.toSorted((a, b) => b.startedAt - a.startedAt)

const styles = {
  list: css.class({ display: 'flex', flexDirection: 'column', margin: 0, padding: 0, paddingLeft: 4, listStyle: 'none' }),
  row: css.class({
    display: 'grid',
    gridTemplateColumns: '14px minmax(0, 1fr) auto auto',
    columnGap: 1,
    alignItems: 'center',
    width: '100%',
    paddingBlock: 0.5,
    paddingInline: 1,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
  }),
  // A still accent dot while the subagent runs (owner 2026-12-16: no spinner anywhere).
  running: css.class({
    justifySelf: 'center',
    width: '7px',
    height: '7px',
    borderRadius: 'full',
    backgroundColor: 'accent',
  }),
  waiting: css.class({ justifySelf: 'center', width: '7px', height: '7px', borderRadius: 'full', backgroundColor: 'fg-subtle' }),
  // The name gives way first: a line whose state read "Waiti…" said nothing (orchestrator 2026-12-24).
  named: css.class({ display: 'flex', alignItems: 'baseline', gap: 1, minWidth: 0 }),
  name: css.class({ flex: '0 9999 auto', minWidth: '40px' }),
  wait: css.class({ flex: '0 1 auto', color: 'fg-muted', fontSize: 'xs' }),
  model: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.75, minWidth: 0, maxWidth: '120px', color: 'fg-subtle', fontSize: 'xs' }),
  age: css.class({ minWidth: '26px', color: 'fg-muted', fontSize: 'xs', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }),
}

const Model = Schema.Struct({
  threadId: Schema.String,
  /** The list row's key this item sits under, in a list about projects; `''` when none was handed. */
  rowKey: Schema.String,
  /** A turn of the thread works now: only then the rows read and refresh. */
  working: Schema.Boolean,
  rows: Schema.Array(TurnChild),
  /** The clock a running row's age counts to, ticking while one runs. */
  now: Schema.Number,
  /** The thread ids the list was last told this island draws; `null` before its first answer. */
  told: Schema.NullOr(Schema.Array(Schema.String)),
  /** The line the pointer or keyboard focus is on, as the list's card was last told it; `null` for none. */
  pointed: Schema.NullOr(HoveredRow),
})

const waitOf = (row: TurnChild) => (row.waitingOn === undefined ? '' : waitingWords({ on: row.waitingOn, detail: row.waitDetail }))

/** The id the list knows the line by: its thread's, else its own. */
const rowId = (row: TurnChild) => row.threadId ?? row.id

/** The id a line's row key gives it under the list row `rowKey`: `<id>@<rowKey>`, or just `<id>` without one. */
const suffixed = (id: string, rowKey: string) => makeRowKey(id, rowKey || undefined)

/** What the list's card shows of a line: this subagent's own work, never its parent's (owner 2026-12-17). */
const hovered = (row: TurnChild, rowKey: string): HoveredRow => ({
  id: suffixed(rowId(row), rowKey),
  thread: row.threadId,
  title: row.name,
  task: row.task === row.name ? '' : row.task,
  doing: row.current ?? '',
  waitsFor: row.waitingOn ?? '',
  ...(row.waitDetail === undefined ? {} : { waitDetail: row.waitDetail }),
  model: row.model ?? '',
  account: row.account ?? '',
  startedAt: row.startedAt,
  since: SubagentLabels.since(row),
})

const sameHovered = Schema.toEquivalence(HoveredRow)

/** What an open card hears of its line's new read: nothing while the line reads the same. */
const followed = (before: HoveredRow | null, after: HoveredRow | null) => {
  if (before === null) return []
  if (after === null) return [IslandEvents.RowHovered({ phase: 'off', row: before })]
  return sameHovered(before, after) ? [] : [IslandEvents.RowHovered({ phase: 'changed', row: after })]
}

/** How long it has worked, or waited, as a thread row gives an age: `now`, then `1m`, `12m`, `3h`; `''` when that is not known. */
const age = (row: TurnChild, now: number) => {
  const since = SubagentLabels.since(row)

  return since === null ? '' : TextKit.age({ now, at: since, style: 'row' })
}

const Def = Html.component({ name: 'RowSubagents', model: Model, message: RowSubagentsMessage, events: IslandEvents })

export const RowSubagentsNoDeps = Def.make({
  init: $ => $.set({ threadId: '', rowKey: '', working: false, rows: [], now: 0, told: null, pointed: null }).run(RecallRowSubagents.make()),
  update: {
    Loaded: ($, { threadId, working, rows, now, rowKey }) => {
      const key = rowKey ?? $.model.rowKey
      const live = rows.filter(row => row.state === 'running' && (row.waitingOn === undefined || row.threadId === null))
      const ids = live.flatMap(row => (row.threadId === null ? [] : [row.threadId]))
      const same = $.model.told !== null && $.model.told.length === ids.length && ids.every(id => $.model.told?.includes(id))
      // An open card follows its line: its step as it moves, and it closes with a line that ended.
      const before = $.model.pointed
      const at = before === null ? undefined : live.find(row => hovered(row, key).id === before.id)
      const after = at === undefined ? null : hovered(at, key)
      const card = followed(before, after)
      return $.evolve({ threadId, rowKey: key, working, rows: live, now, told: ids, pointed: after }).emit(
        ...(same ? [] : [IslandEvents.RowsDrawn({ ids })]),
        ...card,
      )
    },
    Tick: ($, { now }) => $.evolve({ now }),
    Pressed: ($, { id }) => {
      const row = $.model.rows.find(each => each.id === id)
      if (row === undefined) return $.evolve({})
      // Its own thread in a tab, or the one already open on it (owner 2026-12-14: as any other thread); a row with no thread
      // of its own opens the parent thread.
      const panel = SubagentLabels.panelOf(row) ?? { kind: 'thread', params: { threadId: $.model.threadId } }
      return $.emit(IslandEvents.OpenPanel(panel))
    },
    Pointed: ($, { id }) => {
      const row = $.model.rows.find(each => rowId(each) === id)
      if (row === undefined) return $.evolve({})
      const pointed = hovered(row, $.model.rowKey)
      return $.evolve({ pointed }).emit(IslandEvents.RowHovered({ phase: 'on', row: pointed }))
    },
    Left: ($, { id, at }) =>
      $.model.pointed?.id === suffixed(id, $.model.rowKey)
        ? $.evolve({ pointed: null }).emit(IslandEvents.RowHovered({ phase: 'off', row: $.model.pointed, ...(at === null ? {} : { at }) }))
        : $.evolve({}),
    MenuAsked: ($, { id, x, y }) => $.emit(IslandEvents.RowMenuAsked({ id: suffixed(id, $.model.rowKey), x, y })),
  },
  subscriptions: ({ model }) => [
    // A row mounted idle learned of a subagent a minute late, once the list drew it again (owner 2026-12-14): the list now
    // mounts it again as soon as the thread works or has a subagent, and it then follows every message of the thread.
    model.working && model.threadId !== '' ? Subscription.make('subagents', model.threadId, follow) : false,
    model.rows.some(row => row.state === 'running') ? Subscription.make('tick', ticks) : false,
  ],
  view: (h, model) => {
    if (model.rows.length === 0) return h.div.attr('data-row-subagents', '0').attr('hidden', '')
    const rows = ordered(model.rows)
    const keyOf = (row: TurnChild) => suffixed(rowId(row), model.rowKey)
    return h.div.attr('data-row-subagents', String(rows.length)).children(
      h.ul
        .class(styles.list)
        .attr('aria-label', TextKit.plural({ count: rows.length, one: 'subagent' }))
        .children(
          ...rows.map(row =>
            h.li
              .key(row.id)
              .attr('id', `row-${keyOf(row)}`)
              .attr('data-row-hover', keyOf(row))
              // A phone's long press asks for the menu too (the shell's `row-press.ts`). Work with no thread has no actions.
              .attr('data-press-menu', row.threadId === null ? undefined : '')
              .on('mouseenter', RowSubagentsMessage.Pointed({ id: rowId(row) }))
              .on('mouseleave', payload => RowSubagentsMessage.Left({ id: rowId(row), at: hoverIntent.at(payload) }))
              .on('contextmenu', ({ x, y }) => (row.threadId === null ? undefined : RowSubagentsMessage.MenuAsked({ id: row.threadId, x, y })), {
                preventDefault: true,
              })
              .children(
                h.button
                  .attr('type', 'button')
                  .attr('id', `select-${keyOf(row)}`)
                  .class(classes(styles.row, phoneTargets))
                  .attr('data-row-subagent', row.id)
                  .attr('data-state', row.waitingOn === undefined ? row.state : 'waiting')
                  .attr(
                    'aria-label',
                    `${[row.name, waitOf(row) || row.state, row.model === null ? '' : SubagentLabels.shortModel(row.model), age(row, model.now)].filter(part => part !== '').join(', ')}: open it in a tab`,
                  )
                  .on('click', RowSubagentsMessage.Pressed({ id: row.id }))
                  .on('focus', ({ focusVisible }) => (focusVisible ? RowSubagentsMessage.Pointed({ id: rowId(row) }) : undefined))
                  .on('blur', RowSubagentsMessage.Left({ id: rowId(row), at: null }))
                  .children(
                    h.span.class(row.waitingOn === undefined ? styles.running : styles.waiting).attr('aria-hidden', 'true'),
                    h.span
                      .class(styles.named)
                      .children(
                        h.span.class(classes(styles.name, truncate)).children(row.name),
                        row.waitingOn !== undefined && h.span.class(classes(styles.wait, truncate)).attr('data-part', 'wait').children(waitOf(row)),
                      ),
                    row.model === null
                      ? h.span.attr('aria-hidden', 'true')
                      : h.span
                          .class(styles.model)
                          .children(
                            providerIcon(h, { agent: '', provider: '', model: row.model }),
                            h.span.class(truncate).attr('data-part', 'model').children(SubagentLabels.shortModel(row.model)),
                          ),
                    h.span.class(styles.age).attr('data-part', 'age').children(age(row, model.now)),
                  ),
              ),
          ),
        ),
    )
  },
})

/** The rows on Effect UI: their reads take this instance's thread (`local`). */
export const RowSubagents = RowSubagentsNoDeps.pipe(Component.provide([RecallRowSubagents.layer], { local: true }))

export default { component: RowSubagents, events: IslandEvents } satisfies IslandModule
