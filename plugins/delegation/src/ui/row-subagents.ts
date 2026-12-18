import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, inlineError, phoneTargets, truncate } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { providerIcon } from '@notrecode/web-plugin/provider-icon'
import { Clock, Effect, Schema, Stream } from 'effect'
import { delegationRunning, TurnChild } from '../contracts.ts'
import { SubagentLabels } from './subagent-labels.ts'
import { threadChanges } from './thread-changes.ts'

/**
 * A working thread's subagents under its row in the thread list (`thread.row.children`), as dshfiles lists them under an
 * active thread (owner 2026-12-11): one line each, newest first, laid out as the design's compact child row (owner
 * 2026-12-18): a running dot, the name, the model's mark and name, and its age as the thread rows give theirs. The
 * head of the row's opened Subagents list (owner 2026-12-17): the list draws it only while its chevron is open, and pages
 * the settled ones after it, so this island keeps to the running ones and has no pager of its own. A delegated child opens
 * its own thread; a CLI subagent (Claude Code's own `Agent` call) opens the parent thread, where its call is a row.
 *
 * It reads `delegation.running` for its row only while the thread is active (`active` param: a turn works or it has a
 * subagent), again whenever the thread
 * gains a message and every 2 s while a child runs; an idle row draws nothing and reads nothing.
 */

export const RowSubagentsMessage = UiSchema.TaggedEnum({
  Loaded: { threadId: Schema.String, working: Schema.Boolean, rows: Schema.Array(TurnChild), now: Schema.Number },
  Tick: { now: Schema.Number },
  Failed: { message: Schema.String },
  Refresh: {},
  Pressed: { id: Schema.String },
})

export class LoadRowSubagents extends Command.Service<LoadRowSubagents>()('row-subagents/Load', { args: {}, success: RowSubagentsMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const params = yield* IslandParams

      const threadId = params.threadId ?? ''
      // A thread whose own turn is idle while its subagents work still lists them (owner 2026-12-14).
      const working = params['active'] === 'true'
      return () =>
        Effect.flatMap(Clock.currentTimeMillis, now =>
          threadId === '' || !working
            ? Effect.succeed(RowSubagentsMessage.Loaded({ threadId, working, rows: [], now }))
            : client.invoke(delegationRunning, { threads: [threadId] }).pipe(
                Effect.match({
                  onSuccess: answer => RowSubagentsMessage.Loaded({ threadId, working, rows: answer[0]?.children ?? [], now }),
                  onFailure: error => RowSubagentsMessage.Failed({ message: `Its subagents could not be read: ${describeError(error)}` }),
                }),
              ),
        )
    }),
  )
}

/** The thread's own messages: a delegation, a CLI `Agent` call and a child's report each end in one, so the rows read again. */
const watchThread = (threadId: string) => threadChanges(threadId).pipe(Stream.map(() => RowSubagentsMessage.Refresh()))

/** A subagent no run journals and no message of the thread announces still settles within this. */
const polls = Stream.tick('30 seconds').pipe(Stream.map(() => RowSubagentsMessage.Refresh()))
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
  model: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.75, minWidth: 0, maxWidth: '120px', color: 'fg-subtle', fontSize: 'xs' }),
  age: css.class({ minWidth: '26px', color: 'fg-muted', fontSize: 'xs', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }),
}

const Model = Schema.Struct({
  threadId: Schema.String,
  /** A turn of the thread works now: only then the rows read and refresh. */
  working: Schema.Boolean,
  rows: Schema.Array(TurnChild),
  error: Schema.String,
  /** The clock a running row's age counts to, ticking while one runs. */
  now: Schema.Number,
})

// The line sits inside its parent's row: pointing at it shows this subagent's own work, never the parent's card
// (owner 2026-12-17).
const tipOf = (row: TurnChild) =>
  [
    row.name,
    row.task === row.name ? '' : row.task,
    row.current ?? row.result ?? '',
    [row.model === null ? '' : SubagentLabels.shortModel(row.model), row.account ?? ''].filter(Boolean).join(' · '),
  ]
    .filter(Boolean)
    .join('\n')

/** Its age as a thread row gives one: `now`, then `1m`, `12m`, `3h`. */
const age = (row: TurnChild, now: number) => TextKit.age({ now, at: row.startedAt, style: 'row' })

const Def = Html.component({ name: 'RowSubagents', model: Model, message: RowSubagentsMessage, events: IslandEvents })

export const RowSubagentsNoDeps = Def.make({
  init: $ => $.set({ threadId: '', working: false, rows: [], error: '', now: 0 }).run(LoadRowSubagents.make()),
  update: {
    Loaded: ($, { threadId, working, rows, now }) => $.evolve({ threadId, working, rows: rows.filter(row => row.state === 'running'), error: '', now }),
    Failed: ($, { message }) => $.evolve({ error: message }),
    Refresh: $ => $.run(LoadRowSubagents.make()),
    Tick: ($, { now }) => $.evolve({ now }),
    Pressed: ($, { id }) => {
      const row = $.model.rows.find(each => each.id === id)
      if (row === undefined) return $.evolve({})
      // Its own thread in a tab, or the one already open on it (owner 2026-12-14: as any other thread); a row with no thread
      // of its own opens the parent thread.
      const panel = SubagentLabels.panelOf(row) ?? { kind: 'thread', params: { threadId: $.model.threadId } }
      return $.emit(IslandEvents.OpenPanel(panel))
    },
  },
  subscriptions: ({ model }) => [
    // A row mounted idle learned of a subagent a minute late, once the list drew it again (owner 2026-12-14): the list now
    // mounts it again as soon as the thread works or has a subagent, and it then follows every message of the thread.
    model.working && model.threadId !== '' ? Subscription.make('thread', model.threadId, watchThread) : false,
    model.rows.some(row => row.state === 'running') ? Subscription.make('poll', polls) : false,
    model.rows.some(row => row.state === 'running') ? Subscription.make('tick', ticks) : false,
  ],
  view: (h, model) => {
    if (model.rows.length === 0 && model.error === '') return h.div.attr('data-row-subagents', '0').attr('hidden', '')
    const rows = ordered(model.rows)
    return h.div.attr('data-row-subagents', String(rows.length)).children(
      h.ul
        .class(styles.list)
        .attr('aria-label', TextKit.plural({ count: rows.length, one: 'subagent' }))
        .children(
          ...rows.map(row =>
            h.li.key(row.id).children(
              h.button
                .attr('type', 'button')
                .class(classes(styles.row, phoneTargets))
                .attr('data-row-subagent', row.id)
                .attr('data-state', row.state)
                .attr('data-tip', tipOf(row))
                .attr(
                  'aria-label',
                  `${row.name}, ${row.state}${row.model === null ? '' : `, ${SubagentLabels.shortModel(row.model)}`}, started ${age(row, model.now)}: open it in a tab`,
                )
                .on('click', RowSubagentsMessage.Pressed({ id: row.id }))
                .children(
                  h.span.class(styles.running).attr('aria-hidden', 'true'),
                  h.span.class(truncate).children(row.name),
                  row.model === null
                    ? h.span.attr('aria-hidden', 'true')
                    : h.span
                        .class(styles.model)
                        .children(
                          providerIcon(h, { agent: '', provider: '', model: row.model }),
                          h.span.class(truncate).attr('data-part', 'model').children(SubagentLabels.shortModel(row.model)),
                        ),
                  h.span
                    .class(styles.age)
                    .attr('data-part', 'age')
                    .attr('data-tip', TextKit.timestamp({ at: row.startedAt }))
                    .children(age(row, model.now)),
                ),
            ),
          ),
        ),
      model.error !== '' && h.p.class(inlineError).attr('role', 'alert').children(model.error),
    )
  },
})

/** The rows on Effect UI: their reads take this instance's thread (`local`). */
export const RowSubagents = RowSubagentsNoDeps.pipe(Component.provide([LoadRowSubagents.layer], { local: true }))

export default { component: RowSubagents, events: IslandEvents } satisfies IslandModule
