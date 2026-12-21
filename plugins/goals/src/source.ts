import { Kernel } from '@notrecode/kernel/kernel-service'
import { type RunState, runsGet, runsKinds, runsList, runsWatch, RunStates } from '@notrecode/runs'
import { type SourceEvent, SourceFailed, triggerSource } from '@notrecode/triggers'
import { Effect, Option, Schema, Stream } from 'effect'
import type { Store } from './store.ts'

const TurnsConfig = Schema.Struct({ goalId: Schema.NonEmptyString, threadId: Schema.NonEmptyString })

const CursorShape = Schema.Struct({ after: Schema.Number })
const decodeCursor = Schema.decodeUnknownOption(CursorShape)

const failed = (error: { readonly _tag: string }) =>
  new SourceFailed({
    type: 'goal.turns',
    message: error._tag,
    hint: 'The goal source reads runs.watch, runs.get and runs.list; check that the runs plugin is loaded.',
  })

const turnEnded = (run: { readonly runId: string; readonly state: string }): SourceEvent => ({
  key: `run:${run.runId}:${run.state}`,
  subject: `run:${run.runId}`,
  summary: `turn ${run.runId} ${run.state}`,
  data: { runId: run.runId, state: run.state },
})

/**
 * The run kinds that are a thread's turns: every kind `agent.run` starts, the native loop's (`agent.turn`) and each CLI
 * runtime's (`agent.external.claude-code`…), read from the registry so a runtime loaded later counts.
 */
const turnKinds = Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(runsKinds, {})).pipe(
  Effect.map(kinds => kinds.filter(kind => kind.startOperation === 'agent.run').map(kind => kind.kind)),
)

/** The thread's most recently updated turn of any runtime, in one of `states` when given. */
export const latestTurn = Effect.fn('goal latest turn')(function* (input: { readonly threadId: string; readonly states?: ReadonlyArray<RunState> }) {
  const kernel = yield* Kernel
  const latest = yield* Effect.forEach(
    yield* turnKinds,
    kind => kernel.invoke(runsList, { kind, threadId: input.threadId, limit: 1, ...(input.states === undefined ? {} : { states: [...input.states] }) }),
    { concurrency: 'unbounded' },
  )

  return Option.fromUndefinedOr(latest.flat().toSorted((left, right) => right.updatedAt - left.updatedAt)[0])
})

/**
 * `goal.turns`: every agent turn of the goal's thread that ended. Unlike the generic `run` source, which starts "from
 * now" the first time it runs, it first looks at the thread's newest turn: a turn that ended while no supervisor ran
 * (a one-shot `notre goals create`, a restart) still continues the goal. The fire's dedup key (`run:<id>:<state>`) and
 * `goals.continue`'s own bookkeeping make a turn count once.
 */
export const goalTurnsSource = (store: Store) =>
  triggerSource({
    type: 'goal.turns',
    description: 'Internal to the goals plugin: the agent turns of a goal’s thread that ended (completed, failed, cancelled), from where the goal stands.',
    config: TurnsConfig,
    describe: config => ({ summary: `turns of thread ${config.threadId} end (goal ${config.goalId})` }),
    events: (config, context) => {
      const catchUp = Stream.unwrap(
        Effect.gen(function* () {
          const stored = yield* store.byId(config.goalId).pipe(Effect.orElseSucceed(() => Option.none()))
          if (Option.isNone(stored) || stored.value.goal.phase !== 'active') return Stream.empty
          const latest = yield* latestTurn({ threadId: config.threadId })

          const missed =
            Option.isSome(latest) &&
            RunStates.isTerminal(latest.value.state) &&
            latest.value.runId !== stored.value.lastRunId &&
            latest.value.updatedAt >= stored.value.goal.createdAt
          return missed ? Stream.make(turnEnded(latest.value)) : Stream.empty
        }),
      )
      const start = Option.getOrUndefined(decodeCursor(context.cursor))
      const live = Stream.unwrap(Effect.map(Effect.service(Kernel), kernel => kernel.stream(runsWatch, start === undefined ? { fromNow: true } : start))).pipe(
        Stream.mapEffect(event =>
          Effect.gen(function* () {
            const cursor = { after: event.cursor }
            if (event.event._tag !== 'Lifecycle' || !RunStates.isTerminal(event.event.state))
              return { key: null, subject: null, summary: '', data: null, cursor, checkpoint: true } satisfies SourceEvent
            const run = yield* (yield* Kernel).invoke(runsGet, { runId: event.runId })
            const kinds = yield* turnKinds

            if (run.threadId !== config.threadId || !kinds.includes(run.kind))
              return { key: null, subject: null, summary: '', data: null, cursor, checkpoint: true } satisfies SourceEvent
            return { ...turnEnded({ runId: run.runId, state: event.event.state }), cursor } satisfies SourceEvent
          }),
        ),
      )
      return Stream.merge(catchUp, live).pipe(Stream.mapError(failed))
    },
  })
