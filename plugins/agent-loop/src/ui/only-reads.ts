import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { OnlyReads } from '@notrecode/runtime-contracts/only-reads'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { runsWatchLifecycle } from '@notrecode/runs/contracts'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { changeEvents } from '@notrecode/web-plugin/change-signals'
import { isNotExposed, KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { watchOf } from '@notrecode/web-plugin/followed-watch'
import { LiveRead } from '@notrecode/web-plugin/live-read'
import { Notice } from '@notrecode/web-plugin/notice'
import { Clock, Effect, Schema, Stream } from 'effect'
import { agentInterrupt } from '../contracts.ts'
import { agentOnlyReads, OnlyReadsReport } from '../only-reads-contracts.ts'

/**
 * What a thread that only reads says above its composer. The lock refuses the next step of our own agents at once, but a
 * wrapped CLI keeps the rights it started with, so until those ended the thread says "pending", counts them and offers
 * to stop them; then it says "on". A thread in plan mode says the same until its Plan chip is true. A slot item of `thread.composer.dock`; a thread that may change files draws nothing.
 *
 * Everything shown is `agent.onlyReads`; the stop is `agent.interrupt`, the one the composer's own Stop calls.
 */

type Writer = OnlyReadsReport['writers'][number]

/** A turn still listed this long after its stop answered did not stop. */
const stopTakes = 15_000

/** The writers a notice names; the rest are counted. */
const namedWriters = 2

export const OnlyReadsMessage = UiSchema.TaggedEnum({
  Loaded: { report: OnlyReadsReport, now: Schema.Number },
  /** The read failed; `hidden` when this page may not read it at all. */
  Failed: { message: Schema.String, hidden: Schema.Boolean },
  PressedRead: {},
  PressedStop: {},
  /** Every stop answered: the turns whose stop was refused, and when. */
  StopsAnswered: { refused: Schema.Array(Schema.String), at: Schema.Number },
})

const reportRead = (options: { readonly held: boolean; readonly pending: boolean }) =>
  Stream.unwrap(
    IslandParams.use(({ threadId = '' }) =>
      Effect.map(KernelClient, client =>
        threadId === ''
          ? Stream.empty
          : LiveRead.follow({
              changes: Stream.mergeAll(
                [
                  changeEvents({
                    // An agent that starts or ends anywhere may be one of a thread below this one.
                    watch: options.held ? [watchOf(runsWatchLifecycle)] : [],
                    settings: key => key === OnlyReads.key || key === OnlyReads.planKey,
                  }),
                  // A CLI ends after its run did, which nothing announces.
                  ...(options.pending ? [Stream.tick('2 seconds')] : []),
                ],
                { concurrency: 'unbounded' },
              ),
              read: Effect.gen(function* () {
                const report = yield* client.invoke(agentOnlyReads, { threadId })

                return OnlyReadsMessage.Loaded({ report, now: yield* Clock.currentTimeMillis })
              }),
              failed: error => OnlyReadsMessage.Failed({ message: describeError(error), hidden: isNotExposed(error) }),
            }),
      ),
    ),
  )

/** `agent.interrupt` on every listed turn at once. A refusal is told by its run, and read again before it is believed. */
export class StopWriters extends Command.Service<StopWriters>()('agent-loop/only-reads/StopWriters', {
  args: { runIds: Schema.Array(Schema.String) },
  success: OnlyReadsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ runIds }) =>
        Effect.gen(function* () {
          const refused = yield* Effect.forEach(
            runIds,
            runId => client.invoke(agentInterrupt, { runId }).pipe(Effect.match({ onSuccess: () => [], onFailure: () => [runId] })),
            { concurrency: 'unbounded' },
          )

          return OnlyReadsMessage.StopsAnswered({ refused: refused.flat(), at: yield* Clock.currentTimeMillis })
        })
    }),
  )
}

const Model = Schema.Struct({
  report: Schema.NullOr(OnlyReadsReport),
  now: Schema.Number,
  error: Schema.String,
  /** This page saw the thread able to change files, so commands started then may still run. */
  sawWriting: Schema.Boolean,
  /** The turns Stop was pressed for and that are still listed, and when their stops answered (0: not yet). */
  stopping: Schema.Array(Schema.String),
  answeredAt: Schema.Number,
  /** The turns that did not stop and are still listed. */
  failed: Schema.Array(Schema.String),
  /** How many of the turns Stop was pressed for have ended. */
  stopped: Schema.Int,
  asked: Schema.Int,
})
type Model = typeof Model.Type

const styles = {
  dock: css.class({ '&[data-empty="true"]': { display: 'none' } }),
  on: css.class({ margin: 0, paddingInline: 1.5, fontSize: 'xs', color: 'fg-muted', overflowWrap: 'anywhere' }),
}

const turns = (writers: ReadonlyArray<Writer>) => writers.filter(each => each.kind === 'turn')

const countOf = (writers: ReadonlyArray<Writer>) => {
  const agents = turns(writers).length
  const commands = writers.length - agents
  return [
    ...(agents === 0 ? [] : [TextKit.plural({ count: agents, one: 'agent' })]),
    ...(commands === 0 ? [] : [TextKit.plural({ count: commands, one: 'background command' })]),
  ].join(' and ')
}

const placeOf = (writer: Writer, threadId: string) =>
  writer.threadId === threadId ? 'in this thread' : writer.title === null ? 'in another thread' : `in “${TextKit.clip({ text: writer.title, max: 60 })}”`

const nameOf = (writer: Writer, options: { readonly threadId: string; readonly now: number }) => {
  const what = writer.label === null ? writer.agent : `${writer.label} (${writer.agent})`
  return `${what} ${placeOf(writer, options.threadId)}, started ${TextKit.age({ now: options.now, at: writer.startedAt, style: 'detail' })}`
}

const namesOf = (writers: ReadonlyArray<Writer>, options: { readonly threadId: string; readonly now: number }) => {
  const named = writers.slice(0, namedWriters).map(each => nameOf(each, options))
  const more = writers.length - named.length
  return [...named, ...(more === 0 ? [] : [`and ${more} more`])].join('; ')
}

const unseen = 'A background command started earlier may still be writing.'

const nameOfHold = (report: OnlyReadsReport) => (report.why === 'plan' ? 'Plan mode' : 'Only reads')

const pendingText = (report: OnlyReadsReport, now: number) => {
  const { writers } = report
  const opening = `${nameOfHold(report)}: pending. ${countOf(writers)} started earlier and can still change files: ${namesOf(writers, { threadId: report.threadId, now })}.`
  return turns(writers).length === 0
    ? `${opening} ${writers.length === 1 ? 'It ends on its own.' : 'They end on their own.'}`
    : `${opening} ${writers.length === turns(writers).length ? 'A' : 'Another'} background command may still be writing too. Stopping cuts the step in progress, which may leave a half-made change.`
}

const onText = (model: Model, report: OnlyReadsReport) =>
  [
    'Only reads: on.',
    report.by === report.threadId
      ? 'Agents here can read files but not change them.'
      : 'Agents here can read files but not change them, because a thread above this one only reads.',
    ...(model.stopped === 0 ? [] : [`${TextKit.plural({ count: model.stopped, one: 'agent' })} stopped: check the last changes.`]),
    ...(model.sawWriting ? [unseen] : []),
  ].join(' ')

/** Nothing to say: the thread may change files, or it plans and its Plan chip already says so. */
const isQuiet = (model: Model) =>
  model.report === null || model.report.state === 'off' || (model.report.why === 'plan' && model.report.state === 'on' && model.error === '')

const Def = Html.component({ name: 'OnlyReads', model: Model, message: OnlyReadsMessage, events: IslandEvents })

const contentOf = Def.fragment((h, model: Model) => {
  const { report } = model
  if (report === null || isQuiet(model)) return null
  if (model.error !== '')
    return Notice.view(h, {
      tone: 'warning',
      marker: 'only-reads',
      text: `${nameOfHold(report)}: unknown. Who can still change files could not be read: ${model.error}`,
      actions: [{ label: 'Try again', onPress: OnlyReadsMessage.PressedRead() }],
    })
  if (report.state === 'unknown')
    return Notice.hint(h, {
      tone: 'warning',
      marker: 'only-reads',
      text: `${nameOfHold(report)}: unknown. The setting could not be read, so changes are refused. Check it with \`notre config get ${report.why === 'plan' ? OnlyReads.planKey : OnlyReads.key} --thread ${report.by}\`.`,
    })
  if (report.state === 'on') return h.p.class(styles.on).attr('role', 'status').attr('data-only-reads-line', '').children(onText(model, report))
  const stopping = model.stopping.length
  const running = report.writers.filter(each => model.failed.includes(each.runId))
  if (running.length > 0 && stopping === 0)
    return Notice.view(h, {
      tone: 'danger',
      marker: 'only-reads',
      text: `${nameOfHold(report)}: pending. ${countOf(running)} could not be stopped and can still change files: ${namesOf(running, { threadId: report.threadId, now: model.now })}.`,
      actions: [{ label: 'Try again', onPress: OnlyReadsMessage.PressedStop() }],
    })
  const count = turns(report.writers).length

  return Notice.view(h, {
    tone: 'warning',
    marker: 'only-reads',
    text: pendingText(report, model.now),
    busy: stopping > 0,
    actions:
      count === 0
        ? []
        : [
            {
              label: count === 1 ? 'Stop it now' : 'Stop them now',
              onPress: OnlyReadsMessage.PressedStop(),
              busyLabel: `Stopping ${TextKit.plural({ count: stopping, one: 'agent' })}…`,
            },
          ],
  })
})

export const OnlyReadsNoDeps = Def.make({
  init: $ => $.set({ report: null, now: 0, error: '', sawWriting: false, stopping: [], answeredAt: 0, failed: [], stopped: 0, asked: 0 }),
  update: {
    Loaded: ($, { report, now }) => {
      if (report.state === 'off') return $.evolve({ report, now, error: '', sawWriting: true, stopping: [], answeredAt: 0, failed: [], stopped: 0 })
      const listed = new Set(report.writers.map(each => each.runId))
      const left = $.model.stopping.filter(runId => listed.has(runId))
      const late = $.model.answeredAt > 0 && now - $.model.answeredAt >= stopTakes
      return $.evolve({
        report,
        now,
        error: '',
        sawWriting: $.model.sawWriting || report.state === 'pending',
        stopping: late ? [] : left,
        failed: [...$.model.failed.filter(runId => listed.has(runId)), ...(late ? left : [])],
        stopped: $.model.stopped + $.model.stopping.length - left.length,
      })
    },
    Failed: ($, { message, hidden }) => (hidden ? $.evolve({ report: null, error: '' }) : $.evolve({ error: message })),
    PressedRead: $ => $.evolve({ asked: $.model.asked + 1 }),
    PressedStop: $ => {
      const runIds = turns($.model.report?.writers ?? []).map(each => each.runId)
      if ($.model.stopping.length > 0 || runIds.length === 0) return $
      return $.evolve({ stopping: runIds, answeredAt: 0, failed: [] }).run(StopWriters.make({ runIds }))
    },
    StopsAnswered: ($, { refused, at }) => {
      const left = $.model.stopping.filter(runId => !refused.includes(runId))
      return $.evolve({
        stopping: left,
        answeredAt: at,
        // A turn that ended by itself meanwhile refuses its stop too: the read asked for here takes it off the list.
        failed: [...$.model.failed, ...$.model.stopping.filter(runId => refused.includes(runId))],
        asked: $.model.asked + 1,
      })
    },
  },
  subscriptions: ({ model }) => {
    const state = model.report?.state ?? 'off'
    return [Subscription.make('report', [state !== 'off', state === 'pending', model.asked], ([held, pending]) => reportRead({ held, pending }))]
  },
  view: (h, model) => {
    const state = model.report?.state ?? 'off'
    return (
      h.div
        .attr('data-only-reads', state)
        // A thread that may change files draws no box, so the stack keeps no gap for it.
        .attr('data-empty', isQuiet(model) ? 'true' : 'false')
        // A notice waits on a person: twice the room, or a phone hides its button under the fold.
        .attr('data-dock-approval', state !== 'off' && (state !== 'on' || model.error !== '') ? '' : undefined)
        .class(styles.dock)
        .children(contentOf(h, model))
    )
  },
})

/** The notice on Effect UI: its reads take this instance's thread (`local`), never a sibling island's. */
export const OnlyReadsDock = OnlyReadsNoDeps.pipe(Component.provide([StopWriters.layer], { local: true }))

export default { component: OnlyReadsDock, events: IslandEvents } satisfies IslandModule
