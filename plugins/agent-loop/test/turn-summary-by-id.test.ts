import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { human } from '@notrecode/kernel-test/invocation'
import { runKind } from '@notrecode/runs/authoring'
import { runsPlugin } from '@notrecode/runs'
import { runsList, runsStart } from '@notrecode/runs/contracts'
import { threadsPlugin } from '@notrecode/threads'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Schema } from 'effect'
import { turnsSummary, turnsTiming } from '../src/turn-summary-contracts.ts'
import { turnSummaryContributions } from '../src/turn-summary.ts'

/** `turns.summary` asked for named turns reads those runs and no others: a page scrolling a long thread asks a few at a time. */

const database = temporaryDatabase('turns-by-id.db')
const asAlice = withInvocation(human('alice'))

const setup = Effect.gen(function* () {
  /** How many runs each `runs.list` answered. */
  const lists: Array<number> = []
  const turns = definePlugin({
    id: 'fixture-turns',
    version: '1.0.0',
    operations: [turnsSummary, turnsTiming],
    setup: Effect.map(turnSummaryContributions({ footer: false, toolTiming: false }), summary => [
      ...summary,
      ...runKind({
        kind: 'agent.turn',
        description: 'Completes at once, standing in for an agent turn.',
        input: Schema.Struct({}),
        output: Schema.Struct({}),
        run: () => Effect.succeed({}),
      }),
      contribute(runsList).around({
        name: 'count',
        wrap: next => input => Effect.tap(next(input), runs => Effect.sync(() => lists.push(runs.length))),
      }),
    ]),
  })
  const kernel = yield* makeKernelWithBus([threadsPlugin, runsPlugin({ timerPollInterval: '1 day' }), turns])
  const thread = yield* kernel.invoke(threadsCreate, { title: 'Long' }).pipe(asAlice)
  const start = (runId: string) => kernel.invoke(runsStart, { kind: 'agent.turn', input: {}, runId, threadId: thread.id }).pipe(asAlice)
  const ask = (runIds: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      lists.length = 0
      const answer = yield* kernel.invoke(turnsSummary, { threadId: thread.id, runIds }).pipe(asAlice)

      return { turns: answer.turns.map(turn => turn.runId), lists: [...lists] }
    })

  return { start, ask }
})

describe('turns.summary by run id', () => {
  it.effect('reads the runs it was asked for, not the newest of the thread', () =>
    Effect.gen(function* () {
      const { start, ask } = yield* setup
      yield* Effect.forEach(['a', 'b', 'c', 'd', 'e'], start)
      assert.deepStrictEqual(yield* ask(['b']), { turns: ['b'], lists: [1] })
      assert.deepStrictEqual(yield* ask(['unknown']), { turns: [], lists: [0] })
      assert.deepStrictEqual(yield* ask([]), { turns: [], lists: [] })
    }).pipe(Effect.provide(database)),
  )

  it.effect('finds a turn with more than 200 newer ones', () =>
    Effect.gen(function* () {
      const { start, ask } = yield* setup
      yield* Effect.forEach(
        Array.from({ length: 202 }, (_, index) => `turn-${String(index).padStart(3, '0')}`),
        start,
      )
      // Runs of one instant are listed by id, so the last one is the one the newest 200 leave out.
      assert.deepStrictEqual(yield* ask(['turn-201']), { turns: ['turn-201'], lists: [1] })
    }).pipe(Effect.provide(database)),
  )
})
