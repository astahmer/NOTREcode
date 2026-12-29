import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { TextKit, wallSeconds } from '@notrecode/runtime-contracts/text'
import { RunStates, runsGet, runsWatch } from '@notrecode/runs/contracts'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { threadStarts } from '@notrecode/web-plugin/thread-starts'
import { textShimmer } from '@notrecode/web-plugin/text-shimmer'
import { Clock, Effect, Option, Schema, Stream } from 'effect'
import { agentEvents, isAgentProgress } from '../contracts.ts'
import { readStoredCalls, type StoredCall } from './stored-calls.ts'

/**
 * DSH's running tool, first in the composer's end group (owner round 5, r5-img8): its words sweep light (`textShimmer`), the
 * tool or command the turn runs now, and how long it has run. A slot item of `thread.composer.end`; it hears the thread's
 * calls on `agent.events`
 * itself, so the thread panel hands it only the thread. A call parked on an approval or a question is not running: the
 * card under it says it waits, so no clock counts here.
 */

const Call = Schema.Struct({
  runId: Schema.String,
  callId: Schema.String,
  label: Schema.String,
  detail: Schema.String,
  startedAt: Schema.Number,
})
type Call = typeof Call.Type

export const RunningToolMessage = UiSchema.TaggedEnum({
  Placed: { threadId: Schema.String },
  Called: { call: Call },
  /** The call ended, was parked on a person, or its turn is over (`callId` `''`): the chip goes. */
  Ended: { callId: Schema.String },
  /** The call a page found stored after it started: shown unless the live events already answered it (`early`). */
  Found: { call: Call },
  Ticked: { now: Schema.Number },
})

type Message = typeof RunningToolMessage.Type

/**
 * `early`: the calls ended before a stored one was read (`null` once a live call or the turn's end took the chip, so a
 * stored call read late never shows again). Ids that ended are kept, so a stored call that ended is not shown.
 */
const Model = Schema.Struct({
  threadId: Schema.String,
  call: Schema.NullOr(Call),
  now: Schema.Number,
  early: Schema.NullOr(Schema.Array(Schema.String)),
})

/** The item's params as the panel hands them over. */
export class ReadThread extends Command.Service<ReadThread>()('agent-loop/running-tool/ReadThread', { args: {}, success: RunningToolMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return () => Effect.succeed(RunningToolMessage.Placed({ threadId: params.threadId ?? '' }))
    }),
  )
}

/** A shell call's input, when it names a command line. */
const decodeCommand = Schema.decodeUnknownOption(Schema.Struct({ command: Schema.String }))

/**
 * A call as DSH names it beside the model: a shell call by its command's first word (`bash`, `pnpm`), another by its
 * operation's last segment; its whole command or its operation in the tip.
 */
const callOf = (input: {
  readonly runId: string
  readonly callId: string
  readonly operationId: string
  readonly input: Schema.Json
  readonly at: number
}): Call => {
  const command = Option.match(decodeCommand(input.input), { onNone: () => '', onSome: found => found.command })
  const first = command.trim().split(/\s+/u)[0] ?? ''
  return {
    runId: input.runId,
    callId: input.callId,
    label: first === '' ? (input.operationId.split('.').at(-1) ?? input.operationId) : first,
    detail: command === '' ? input.operationId : command,
    startedAt: input.at,
  }
}

/** The `agent.events` subscription the transport says the server heard: a change after it reaches the page. */
const ofSubscription = Schema.decodeUnknownOption(Schema.Struct({ threadId: Schema.String }))
const heardAgain = (threadId: string) =>
  Stream.unwrap(
    KernelClient.use(client =>
      Effect.succeed(
        (client.following ?? Stream.empty).pipe(
          Stream.filter(entry => entry.operation === agentEvents.id && Option.getOrUndefined(ofSubscription(entry.input))?.threadId === threadId),
        ),
      ),
    ),
  )

/**
 * One read of the stored calls: each stored result ends its call (a call that ended in a gap of the live events is taken
 * off here), then the newest call without a result is found, when its run still runs. A failed read answers nothing.
 */
const readStoredNow = (threadId: string) =>
  KernelClient.use(client =>
    readStoredCalls(client, threadId).pipe(
      Effect.flatMap((stored): Effect.Effect<ReadonlyArray<Message>, unknown, KernelClient> => {
        const answered = new Set(stored.results.map(result => result.callId))
        const ended: ReadonlyArray<Message> = stored.results.map(result => RunningToolMessage.Ended({ callId: result.callId }))
        // The newest call without a result decides alone: a question waits on a person, and no older call is drawn in its place.
        const asked: StoredCall | undefined = stored.calls.findLast(call => !answered.has(call.callId))
        if (asked === undefined || asked.tool === 'questions.ask') return Effect.succeed(ended)
        return client.invoke(runsGet, { runId: asked.runId }).pipe(
          Effect.map((run): ReadonlyArray<Message> =>
            run.state === 'running'
              ? [
                  ...ended,
                  RunningToolMessage.Found({
                    call: callOf({ runId: asked.runId, callId: asked.callId, operationId: asked.tool, input: asked.input, at: asked.at }),
                  }),
                ]
              : ended,
          ),
        )
      }),
      Effect.catch(() => Effect.succeed([])),
    ),
  )

/** The stored calls, read at the start and again each time the server hears this thread's `agent.events` subscription. */
const watchStored = (threadId: string) =>
  Stream.merge(heardAgain(threadId), Stream.make(undefined)).pipe(
    Stream.mapEffect(() => readStoredNow(threadId)),
    Stream.flatMap(Stream.fromIterable),
    Stream.catch(() => Stream.empty),
  )

const watchCalls = (threadId: string) =>
  // The stored calls go first: their listener is up before the request goes out, and the server's word needs a round trip, so nothing it says is missed.
  Stream.merge(
    watchStored(threadId),
    Stream.unwrap(KernelClient.use(client => Effect.map(threadStarts.reading(threadId), options => client.stream(agentEvents, { threadId }, options)))).pipe(
      Stream.filter(isAgentProgress),
      Stream.mapEffect(delivery =>
        Effect.map(Clock.currentTimeMillis, at => {
          const event = delivery.event
          if (event._tag === 'ToolCalled') {
            // A question waits on a person as an approval does.
            if (event.operationId === 'questions.ask') return RunningToolMessage.Ended({ callId: '' })
            return RunningToolMessage.Called({
              call: callOf({ runId: event.runId, callId: event.callId, operationId: event.operationId, input: event.input, at }),
            })
          }
          if (event._tag === 'ToolFinished' || event._tag === 'ApprovalNeeded') return RunningToolMessage.Ended({ callId: event.callId })
          if (event._tag === 'TurnFinished' || event._tag === 'Interrupted') return RunningToolMessage.Ended({ callId: '' })
          return null
        }),
      ),
      Stream.filter(message => message !== null),
      Stream.catch(() => Stream.empty),
    ),
  )

const ticks = wallSeconds.pipe(Stream.map(now => RunningToolMessage.Ticked({ now })))

/**
 * The run's own journal settles the chip when its lifecycle ends, cancel included: a stopped turn whose turn body never
 * reaches a step boundary publishes no TurnFinished of its own.
 */
const watchRun = (runId: string) =>
  Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(runsWatch, { runId })))).pipe(
    Stream.filter(entry => entry.event._tag === 'Lifecycle' && RunStates.isTerminal(entry.event.state)),
    Stream.map(() => RunningToolMessage.Ended({ callId: '' })),
    Stream.catch(() => Stream.empty),
  )

const styles = {
  chip: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.75,
    // Its label cuts to an ellipsis before the row overflows, while the clock stays whole inside the chip.
    maxWidth: '200px',
    minWidth: 0,
    height: '28px',
    paddingInline: 1,
    overflow: 'hidden',
    color: 'fg-muted',
    fontSize: 'sm',
    whiteSpace: 'nowrap',
    // A full row has no room for it, on a phone or in a narrow pane; the Working row above the composer still names the tool.
    phone: { maxWidth: '120px', paddingInline: 0.5, composerFull: { display: 'none' } },
    composerCramped: { display: 'none' },
    composerTouchCramped: { display: 'none' },
    composerTouchFull: { display: 'none' },
    composerPaneRunning: { display: 'none' },
  }),
  // A phone keeps the clock alone: the Working row above the composer names the tool, so the row has room for the seat.
  label: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', color: 'fg', phone: { display: 'none' } }),
  time: css.class({ flex: 'none', fontVariantNumeric: 'tabular-nums' }),
}

const Def = Html.component({ name: 'RunningTool', model: Model, message: RunningToolMessage, events: IslandEvents })

/** The chip without its params read: a test places it with `Placed`. */
export const RunningToolNoDeps = Def.make({
  init: $ => $.set({ threadId: '', call: null, now: 0, early: [] }).run(ReadThread.make()),
  subscriptions: $ => [
    $.model.threadId === '' ? false : Subscription.make('calls', $.model.threadId, watchCalls),
    $.model.call === null ? false : Subscription.make('tick', ticks),
    $.model.call === null ? false : Subscription.make('run', $.model.call.runId, watchRun),
  ],
  update: {
    Placed: ($, { threadId }) => $.evolve({ threadId }),
    Called: ($, { call }) => $.evolve({ call, now: Math.max($.model.now, call.startedAt), early: null }),
    Ended: ($, { callId }) =>
      $.evolve({
        call: $.model.call !== null && (callId === '' || callId === $.model.call.callId) ? null : $.model.call,
        early: callId === '' ? null : $.model.early === null || $.model.early.includes(callId) ? $.model.early : [...$.model.early, callId],
      }),
    // A stored call the live events already answered (ended, or the turn did) stays off; one not answered is the running call.
    // Only a live call or the turn's end takes `early`; a stored read never does.
    Found: ($, { call }) =>
      $.model.early === null || $.model.early.includes(call.callId) ? $.model : $.evolve({ call, now: Math.max($.model.now, call.startedAt) }),
    Ticked: ($, { now }) => $.evolve({ now }),
  },
  view: (h, model) => {
    const call: Call | null = model.call
    if (call === null) return h.span.attr('data-running-tool-idle', '').attr('hidden', '')
    return h.span
      .class(styles.chip)
      .attr('data-running-tool', call.callId)
      .attr('role', 'status')
      .attr('data-tip', call.detail === '' ? call.label : call.detail)
      .attr('data-tip-side', 'top')
      .children(
        h.span.class(styles.label).children(h.span.class(textShimmer).attr('data-shimmer', '').children(call.label)),
        h.span
          .class(styles.time)
          .attr('data-part', 'running-time')
          .children(TextKit.duration({ millis: Math.max(0, model.now - call.startedAt) })),
      )
  },
})

export const RunningTool = RunningToolNoDeps.pipe(Component.provide([ReadThread.layer], { local: true }))

export default { component: RunningTool, events: IslandEvents } satisfies IslandModule
