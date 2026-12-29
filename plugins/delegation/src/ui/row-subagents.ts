import { Command, Component, Mount, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { makeRowKey, IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { classes, phoneTargets, truncate } from '@notrecode/web-plugin/design'
import { hoverIntent, LeftAt } from '@notrecode/web-plugin/hover-intent'
import { HoveredRow, waitingWords } from '@notrecode/web-plugin/hovered-row'
import { listHands } from '@notrecode/web-plugin/list-hands'
import { modelShortName } from '@notrecode/web-plugin/model-short-name'
import { providerIcon } from '@notrecode/web-plugin/provider-icon'
import { Clock, Effect, Option, Schema, Stream } from 'effect'
import { TurnChild } from '../contracts.ts'
import { SubagentLabels } from './subagent-labels.ts'
import { ThreadSubagentsSource } from './thread-subagents-source.ts'

/**
 * The list owns every subagent with a thread, even when it starts another turn. This slot draws only work
 * without a thread. Mirrored CLI calls tell the list their model and activity through RowsDrawn since the
 * mirrored thread may have no turn of its own. The card, banner and this slot share ThreadSubagentsSource.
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
  Held: { held: Schema.Boolean },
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

/** Gives up its width before a neighbour that shrinks by 1. */
const shrinkFirst = '0 9999 auto'
/** What a subagent's name keeps, about ten letters, before the model beside it has given up its own name. */
const nameRoom = '72px'

const styles = {
  list: css.class({ display: 'flex', flexDirection: 'column', margin: 0, padding: 0, paddingLeft: 4, listStyle: 'none', containerType: 'inline-size' }),
  row: css.class({
    display: 'flex',
    gap: 1,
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
    flex: 'none',
    $raw: { marginInline: '3.5px' },
    width: '7px',
    height: '7px',
    borderRadius: 'full',
    backgroundColor: 'accent',
  }),
  waiting: css.class({ flex: 'none', $raw: { marginInline: '3.5px' }, width: '7px', height: '7px', borderRadius: 'full', backgroundColor: 'fg-subtle' }),
  named: css.class({ display: 'flex', alignItems: 'baseline', gap: 1, flex: `1 1 ${nameRoom}`, minWidth: 0 }),
  // The name gives way before the state beside it: a line whose state read "Waiti…" said nothing (orchestrator 2026-12-24).
  name: css.class({ flex: shrinkFirst, minWidth: 'min(40px, 100%)' }),
  wait: css.class({ flex: '0 1 auto', color: 'fg-muted', fontSize: 'xs' }),
  model: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.75,
    flex: shrinkFirst,
    minWidth: '16px',
    maxWidth: '120px',
    color: 'fg-subtle',
    fontSize: 'xs',
  }),
  // Under this width a cut model name is a letter or two: the maker's mark stands alone, and the subagent's name takes the room.
  modelName: css.class({ '@container (inline-size < 198px)': { display: 'none' } }),
  age: css.class({ flex: 'none', minWidth: '26px', color: 'fg-muted', fontSize: 'xs', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }),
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
  /** A change of membership waits for the same quiet moment as the parent list. */
  next: Schema.NullOr(Schema.Array(TurnChild)),
  told: Schema.NullOr(Schema.Record(Schema.String, Schema.String)),
  /** The line the pointer or keyboard focus is on, as the list's card was last told it; `null` for none. */
  pointed: Schema.NullOr(HoveredRow),
})

const waitOf = (row: TurnChild) => (row.waitingOn === undefined ? '' : waitingWords({ on: row.waitingOn, detail: row.waitDetail }))

/** The id a line's row key gives it under the list row `rowKey`: `<id>@<rowKey>`, or just `<id>` without one. */
const suffixed = (id: string, rowKey: string) => makeRowKey(id, rowKey || undefined)

/** What the list's card shows of a line: this subagent's own work, never its parent's (owner 2026-12-17). */
const hovered = (row: TurnChild, rowKey: string): HoveredRow => ({
  id: suffixed(row.id, rowKey),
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

export const watchHands = Mount.makeStream('SubagentHands', { args: {} }, (node: Element) =>
  listHands(node).pipe(Stream.map(held => RowSubagentsMessage.Held({ held }))),
)
const sameWork = Schema.toEquivalence(Schema.Record(Schema.String, Schema.String))

const Def = Html.component({ name: 'RowSubagents', model: Model, message: RowSubagentsMessage, events: IslandEvents })

export const RowSubagentsNoDeps = Def.make({
  init: $ => $.set({ threadId: '', rowKey: '', working: false, rows: [], now: 0, next: null, told: null, pointed: null }).run(RecallRowSubagents.make()),
  update: {
    Loaded: ($, { threadId, working, rows, now, rowKey }) => {
      const key = rowKey ?? $.model.rowKey
      const latest = rows.filter(row => row.state === 'running' && row.threadId === null)
      const workingCalls = Object.fromEntries(
        rows.flatMap(row =>
          row.source === 'cli' && row.threadId !== null && row.state === 'running' && row.waitingOn === undefined ? [[row.threadId, row.model ?? '']] : [],
        ),
      )
      const same = $.model.told !== null && sameWork($.model.told, workingCalls)
      const next = $.model.next === null ? null : latest
      const byId = new Map(latest.map(row => [row.id, row]))
      const live = next === null ? latest : $.model.rows.map(row => byId.get(row.id) ?? row)
      // An open card follows its line: its step as it moves, and it closes with a line that ended.
      const before = $.model.pointed
      const at = before === null ? undefined : live.find(row => hovered(row, key).id === before.id)
      const after = at === undefined ? null : hovered(at, key)
      const card = followed(before, after)
      return $.evolve({ threadId, rowKey: key, working, rows: live, next, now, told: workingCalls, pointed: after }).emit(
        ...(same ? [] : [IslandEvents.RowsDrawn({ ids: [], working: workingCalls })]),
        ...card,
      )
    },
    Held: ($, { held }) => {
      if (held) return $.evolve({ next: $.model.next ?? $.model.rows })
      const rows = $.model.next ?? $.model.rows
      const before = $.model.pointed
      const row = rows.find(each => suffixed(each.id, $.model.rowKey) === before?.id)
      const pointed = row === undefined ? null : hovered(row, $.model.rowKey)
      return $.evolve({ next: null, rows, pointed }).emit(...followed(before, pointed))
    },
    Tick: ($, { now }) => $.evolve({ now }),
    Pressed: ($, { id }) => {
      const row = $.model.rows.find(each => each.id === id)
      if (row === undefined) return $.evolve({})
      return $.emit(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: $.model.threadId } }))
    },
    Pointed: ($, { id }) => {
      const row = $.model.rows.find(each => each.id === id)
      if (row === undefined) return $.evolve({})
      const pointed = hovered(row, $.model.rowKey)
      return $.evolve({ pointed }).emit(IslandEvents.RowHovered({ phase: 'on', row: pointed }))
    },
    Left: ($, { id, at }) =>
      $.model.pointed?.id === suffixed(id, $.model.rowKey)
        ? $.evolve({ pointed: null }).emit(IslandEvents.RowHovered({ phase: 'off', row: $.model.pointed, ...(at === null ? {} : { at }) }))
        : $.evolve({}),
  },
  subscriptions: ({ model }) => [
    // A row mounted idle learned of a subagent a minute late, once the list drew it again (owner 2026-12-14): the list now
    // mounts it again as soon as the thread works or has a subagent, and it then follows every message of the thread.
    model.working && model.threadId !== '' ? Subscription.make('subagents', model.threadId, follow) : false,
    model.rows.some(row => row.state === 'running') ? Subscription.make('tick', ticks) : false,
  ],
  view: (h, model) => {
    const host = h.div.onMount(watchHands())
    if (model.rows.length === 0) return host.attr('data-row-subagents', '0').attr('hidden', '')
    const rows = ordered(model.rows)
    const keyOf = (row: TurnChild) => suffixed(row.id, model.rowKey)
    return host.attr('data-row-subagents', String(rows.length)).children(
      h.ul
        .class(styles.list)
        .attr('aria-label', TextKit.plural({ count: rows.length, one: 'subagent' }))
        .children(
          ...rows.map(row =>
            h.li
              .key(row.id)
              .attr('id', `row-${keyOf(row)}`)
              .attr('data-row-hover', keyOf(row))
              .on('mouseenter', RowSubagentsMessage.Pointed({ id: row.id }))
              .on('mouseleave', payload => RowSubagentsMessage.Left({ id: row.id, at: hoverIntent.at(payload) }))
              .children(
                h.button
                  .attr('type', 'button')
                  .attr('id', `select-${keyOf(row)}`)
                  .class(classes(styles.row, phoneTargets))
                  .attr('data-row-subagent', row.id)
                  .attr('data-state', row.waitingOn === undefined ? row.state : 'waiting')
                  .attr(
                    'aria-label',
                    `${[row.name, waitOf(row) || row.state, row.model === null ? '' : modelShortName(row.model), age(row, model.now)].filter(part => part !== '').join(', ')}: open it in a tab`,
                  )
                  .on('click', RowSubagentsMessage.Pressed({ id: row.id }))
                  .on('focus', ({ focusVisible }) => (focusVisible ? RowSubagentsMessage.Pointed({ id: row.id }) : undefined))
                  .on('blur', RowSubagentsMessage.Left({ id: row.id, at: null }))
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
                            h.span.class(classes(styles.modelName, truncate)).attr('data-part', 'model').children(modelShortName(row.model)),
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
