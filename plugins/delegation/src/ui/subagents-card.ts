import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { wallSeconds } from '@notrecode/runtime-contracts/text'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { cardTabs } from '@notrecode/web-plugin/card-tabs'
import { classes, inlineError, phoneTargets } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { pageSettings } from '@notrecode/web-plugin/page-settings'
import { Clock, Effect, Schema, Stream } from 'effect'
import { delegationThreadSubagents, ThreadSubagent } from '../contracts.ts'
import { SubagentList } from './subagent-list.ts'
import { threadChanges } from './thread-changes.ts'

/**
 * The Subagents card's body in the thread's context column (`context.card:delegation.subagents`, owner 2026-12-16):
 * the same rows the composer's expanded list draws (`subagent-list.ts`) — each subagent with its live step or outcome,
 * model and elapsed time, and its own ↗ to open it — from `delegation.threadSubagents`: the running ones first, then the
 * recent settled ones (owner 2026-12-17: "25 subagents finished" alone said nothing). The thread list's window caps it:
 * `web.subagentsShown` rows, then Show more for `web.subagentsMore` more. The card's header carries the counts. Re-read when the coordinator's thread gains a message, every 2 s while one runs (every 15 s
 * otherwise) and on a live wall-second tick while one runs. Each thread's last answer is kept for the page's life: the
 * card mounts again with every tab switch, and draws that answer at once while it reads again (owner 2026-12-17).
 *
 * Two quiet tabs (owner 2026-12-18, research/context-card-tabs-2026-12-18.md): Running, the default, and All, with a
 * red ✗n for the failed ones. A thread opened with nothing running starts on All; after that the person's choice sticks
 * for the thread, and nothing switches under them when a subagent starts or settles.
 */

const empty: typeof delegationThreadSubagents.output.Type = {
  rows: [],
  count: 0,
  running: 0,
  finished: 0,
  runningText: '',
  finishedText: '',
}

export const SubagentsCardMessage = UiSchema.TaggedEnum({
  Loaded: { threadId: Schema.String, rows: Schema.Array(ThreadSubagent), finished: Schema.Number, now: Schema.Number },
  /** The thread's answer this page kept from an earlier mount, drawn until the read answers. */
  Recalled: { threadId: Schema.String, rows: Schema.Array(ThreadSubagent), finished: Schema.Number, now: Schema.Number },
  /** Nothing kept for the thread yet. */
  Missed: { threadId: Schema.String },
  Failed: { message: Schema.String },
  Refresh: {},
  Ticked: { now: Schema.Number },
  /** The page's subagent window settings, now and after each change. */
  Windowed: { shown: Schema.Number, more: Schema.Number },
  ShowMore: {},
  SelectedView: { view: Schema.Literals(['running', 'all']) },
  OpenedThread: { threadId: Schema.String },
  RevealedCall: { callId: Schema.String },
})

/** The threads whose last answer this page keeps: the ones a person switches between. */
const keptThreads = 32

interface Kept {
  readonly rows: ReadonlyArray<ThreadSubagent>
  readonly finished: number
  readonly now: number
}

const keptByThread = new Map<string, Kept>()

/** The tab each thread's card shows, kept for the page's life like its answer. */
const viewByThread = new Map<string, 'running' | 'all'>()

const firstView = (rows: ReadonlyArray<ThreadSubagent>) => (rows.every(row => row.mark !== 'running') ? 'all' : 'running')

const keep = (threadId: string, kept: Kept) => {
  keptByThread.delete(threadId)
  keptByThread.set(threadId, kept)
  const oldest = keptByThread.keys().next()
  if (keptByThread.size > keptThreads && oldest.done !== true) keptByThread.delete(oldest.value)
}

export class RecallCard extends Command.Service<RecallCard>()('subagents-card/Recall', { args: {}, success: SubagentsCardMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams
      const threadId = params.threadId ?? ''

      return () =>
        Effect.sync(() => {
          const kept = keptByThread.get(threadId)
          return kept === undefined ? SubagentsCardMessage.Missed({ threadId }) : SubagentsCardMessage.Recalled({ threadId, ...kept, rows: [...kept.rows] })
        })
    }),
  )
}

export class LoadCard extends Command.Service<LoadCard>()('subagents-card/Load', { args: {}, success: SubagentsCardMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const params = yield* IslandParams
      const threadId = params.threadId ?? ''

      return () =>
        threadId === ''
          ? Effect.succeed(SubagentsCardMessage.Loaded({ threadId, rows: [], finished: 0, now: 0 }))
          : Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis
              const answer = yield* client.invoke(delegationThreadSubagents, { threadId }).pipe(Effect.orElseSucceed(() => empty))
              keep(threadId, { rows: answer.rows, finished: answer.finished, now })

              return SubagentsCardMessage.Loaded({ threadId, rows: answer.rows, finished: answer.finished, now })
            }).pipe(
              Effect.match({
                onSuccess: value => value,
                onFailure: error => SubagentsCardMessage.Failed({ message: `The thread's subagents could not be read: ${describeError(error)}` }),
              }),
            )
    }),
  )
}

const watchThread = (threadId: string) => threadChanges(threadId).pipe(Stream.map(() => SubagentsCardMessage.Refresh()))

/** A subagent no run journals and no message of the thread announces still settles within this. */
const polls = Stream.tick('15 seconds').pipe(Stream.map(() => SubagentsCardMessage.Refresh()))
const ticks = wallSeconds.pipe(Stream.map(now => SubagentsCardMessage.Ticked({ now })))

/** The thread list's subagent window (`web.subagentsShown`, `web.subagentsMore`), so both lists cap alike. */
const isWindowSize = Schema.is(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })))
const defaultShown = 8
const defaultMore = 20
const subagentWindow = Stream.suspend(() => pageSettings.of().follow(['web.subagentsShown', 'web.subagentsMore'])).pipe(
  Stream.map(([shown, more]) =>
    SubagentsCardMessage.Windowed({ shown: isWindowSize(shown) ? shown : defaultShown, more: isWindowSize(more) ? more : defaultMore }),
  ),
)

const styles = {
  card: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0 }),
  empty: css.class({ marginInline: 1, color: 'fg-muted', fontSize: 'xs' }),
  more: css.class({
    alignSelf: 'flex-start',
    marginLeft: 1,
    paddingBlock: 0.25,
    paddingInline: 1,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
  }),
}

const Model = Schema.Struct({
  threadId: Schema.String,
  rows: Schema.Array(ThreadSubagent),
  finished: Schema.Number,
  now: Schema.Number,
  error: Schema.String,
  /** A read answered on this mount: a kept answer recalled after it is older and changes nothing. */
  read: Schema.Boolean,
  /** The window's first rows and each Show more's (`web.subagentsShown`, `web.subagentsMore`), and the presses so far. */
  shown: Schema.Number,
  more: Schema.Number,
  pressed: Schema.Number,
  /** The tab shown; `''` until the first answer picks it. */
  view: Schema.Literals(['', 'running', 'all']),
})

/**
 * The tab the card keeps: the one already shown, else the one picked earlier for the thread, else the first answer with
 * rows decides (an empty answer decides nothing).
 */
const viewOf = (shown: '' | 'running' | 'all', threadId: string, rows: ReadonlyArray<ThreadSubagent>): '' | 'running' | 'all' => {
  if (shown !== '') return shown
  const earlier = viewByThread.get(threadId)
  if (earlier !== undefined) return earlier
  if (rows.length === 0) return ''
  const picked = firstView(rows)
  viewByThread.set(threadId, picked)
  return picked
}

const Def = Html.component({ name: 'SubagentsCard', model: Model, message: SubagentsCardMessage, events: IslandEvents })

export const SubagentsCardNoDeps = Def.make({
  init: $ =>
    $.set({ threadId: '', rows: [], finished: 0, now: 0, error: '', read: false, shown: defaultShown, more: defaultMore, pressed: 0, view: '' }).run(
      RecallCard.make(),
      LoadCard.make(),
    ),
  update: {
    Loaded: ($, { threadId, rows, finished, now }) =>
      $.evolve({ threadId, rows: [...rows], finished, now, error: '', read: true, view: viewOf($.model.view, threadId, rows) }),
    Recalled: ($, { threadId, rows, finished, now }) =>
      $.model.read ? $ : $.evolve({ threadId, rows: [...rows], finished, now, view: viewOf($.model.view, threadId, rows) }),
    Missed: ($, { threadId }) => ($.model.read ? $ : $.evolve({ threadId })),
    Failed: ($, { message }) => $.evolve({ error: message }),
    Refresh: $ => $.run(LoadCard.make()),
    Ticked: ($, { now }) => $.evolve({ now }),
    Windowed: ($, { shown, more }) => $.evolve({ shown, more }),
    ShowMore: $ => $.evolve({ pressed: $.model.pressed + 1 }),
    SelectedView: ($, { view }) => {
      viewByThread.set($.model.threadId, view)
      return $.evolve({ view, pressed: 0 })
    },
    OpenedThread: ($, { threadId }) => $.emit(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId } })),
    RevealedCall: ($, { callId }) => $.emit(IslandEvents.RunCommand({ command: 'timeline.tool.reveal', input: { callId } })),
  },
  subscriptions: ({ model }) => {
    const running = model.rows.some(row => row.mark === 'running')
    return [
      model.threadId === '' ? false : Subscription.make('thread', model.threadId, watchThread),
      Subscription.make('poll', polls),
      running ? Subscription.make('tick', 'clock', () => ticks) : false,
      Subscription.make('window', 'settings', () => subagentWindow),
    ]
  },
  view: (h, model) => {
    const active = model.rows.filter(row => row.mark === 'running')
    const view = model.view === '' ? 'running' : model.view
    const listed = view === 'running' ? active : model.rows
    const drawn = model.shown + model.pressed * model.more
    const onOpen = (row: ThreadSubagent) =>
      row.threadId !== null
        ? SubagentsCardMessage.OpenedThread({ threadId: row.threadId })
        : row.callId !== null
          ? SubagentsCardMessage.RevealedCall({ callId: row.callId })
          : undefined
    return h.div
      .class(styles.card)
      .attr('data-part', 'subagents-card')
      .attr('data-subagents-active', String(active.length))
      .attr('data-subagents-finished', String(model.finished))
      .children(
        model.error !== '' && h.p.class(inlineError).attr('role', 'alert').children(model.error),
        model.rows.length > 0 &&
          cardTabs(h, {
            key: 'subagents-tabs',
            label: 'Subagents',
            value: view,
            tabs: [
              { value: 'running', label: 'Running', count: active.length },
              { value: 'all', label: 'All', count: active.length + model.finished, failed: model.rows.filter(row => row.mark === 'failed').length },
            ],
            onSelect: value => SubagentsCardMessage.SelectedView({ view: value === 'all' ? 'all' : 'running' }),
            body: [
              listed.length === 0
                ? h.p.class(styles.empty).attr('data-part', 'subagents-none').children('None running')
                : SubagentList(h, { rows: listed.slice(0, drawn), now: model.now, onOpen, label: 'Subagents', stacked: true }),
              listed.length > drawn &&
                h.button
                  .attr('type', 'button')
                  .class(classes(styles.more, phoneTargets))
                  .attr('data-part', 'subagents-more')
                  .on('click', SubagentsCardMessage.ShowMore())
                  .children('Show more'),
            ],
          }),
      )
  },
})

/** Subagents card on Effect UI: its read takes this instance's thread (`local`). */
export const SubagentsCard = SubagentsCardNoDeps.pipe(Component.provide([LoadCard.layer, RecallCard.layer], { local: true }))

export default { component: SubagentsCard, events: IslandEvents } satisfies IslandModule
