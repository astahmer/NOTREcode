import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { awaitEvent, runKind, runsPlugin, runsSignal, runsStart, WaitOutcome } from '@notrecode/runs'
import { emptyFacts, threadsPlacementFacts } from '@notrecode/threads/facts'
import { Effect, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { accountsAdd, accountsSelect, accountsThread, accountsUseForThread, accountsWorking } from '../src/contracts.ts'
import { accountsKernel, withEnv } from './harness.ts'

/** A turn that parks until its thread's `done` event: a run still going, as a working thread's is. */
const turnsPlugin = definePlugin({
  id: 'fixture-turns',
  version: '1.0.0',
  setup: Effect.succeed(
    runKind({
      kind: 'fixture.turn',
      description: 'Waits for the done event.',
      input: Schema.Struct({}),
      output: WaitOutcome,
      run: () => awaitEvent('done', { key: 'signal' }),
    }),
  ),
})

/** Claude Code's turns, parked the same way. */
const cliTurnsPlugin = definePlugin({
  id: 'fixture-cli-turns',
  version: '1.0.0',
  setup: Effect.succeed(
    runKind({
      kind: 'agent.external.claude-code',
      description: 'Waits for the done event.',
      input: Schema.Struct({}),
      output: WaitOutcome,
      run: () => awaitEvent('done', { key: 'signal' }),
    }),
  ),
})

/** Claude Code's turns that say which account they run as. */
const namedCliTurnsPlugin = definePlugin({
  id: 'fixture-named-cli-turns',
  version: '1.0.0',
  setup: Effect.succeed(
    runKind({
      kind: 'agent.external.claude-code',
      description: 'Waits for the done event.',
      input: Schema.Struct({ agent: Schema.String, account: Schema.String }),
      output: WaitOutcome,
      run: () => awaitEvent('done', { key: 'signal' }),
    }),
  ),
})

/** NOTREcode's own agent's turns: the input names the agent and its model, as `agent.turn` does. */
const ownTurnsPlugin = definePlugin({
  id: 'fixture-own-turns',
  version: '1.0.0',
  setup: Effect.succeed(
    runKind({
      kind: 'fixture.own-turn',
      description: 'Waits for the done event.',
      input: Schema.Struct({ agent: Schema.String, model: Schema.String }),
      output: WaitOutcome,
      run: () => awaitEvent('done', { key: 'signal' }),
    }),
  ),
})

/** What the thread list says: `works` works, every other thread waits. */
const placementsPlugin = definePlugin({
  id: 'fixture-placements',
  version: '1.0.0',
  operations: [threadsPlacementFacts],
  setup: Effect.succeed([
    contribute(threadsPlacementFacts).impl({
      name: 'fixture',
      run: input =>
        Effect.succeed({
          facts: (input.threads ?? []).map(thread => ({
            ...emptyFacts(thread),
            newestSeq: 0,
            state: thread === 'works' ? ('working' as const) : ('waiting' as const),
          })),
        }),
    }),
  ]),
})

describe('accounts.working', () => {
  it.effect('names, per account, the threads with a run still going under the account they were routed to', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel({ plugins: [runsPlugin(), turnsPlugin] })
      yield* kernel.invoke(accountsAdd, { id: 'first', kind: 'claude', priority: 0 })
      yield* kernel.invoke(accountsAdd, { id: 'second', kind: 'claude', priority: 1 })
      // Routing records each thread's account; a pinned one reaches the second account.
      yield* kernel.invoke(accountsSelect, { kind: 'claude', thread: 'a' })
      yield* kernel.invoke(accountsSelect, { kind: 'claude', thread: 'b' })
      yield* kernel.invoke(accountsSelect, { kind: 'claude', thread: 'c', exclude: ['first'] })
      for (const thread of ['a', 'b', 'c']) yield* kernel.invoke(runsStart, { kind: 'fixture.turn', input: {}, threadId: thread, runId: `turn-${thread}` })
      // Thread b's turn ends: it no longer counts.
      yield* kernel.invoke(runsSignal, { event: 'done', runId: 'turn-b' })

      const working = yield* kernel.invoke(accountsWorking, {})
      const byAccount = Object.fromEntries(working.map(entry => [entry.account, [...entry.threads].sort()]))
      assert.deepStrictEqual(byAccount, { first: ['a'], second: ['c'] })
    }),
  )

  // Owner, 2026-12-23: the badge said 43 while the bar said "37 at work": it counted parked threads, and a thread that
  // once ran on another kind of account under both.
  it.effect("counts the threads the list says work, each under its running turn's account", () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel({ plugins: [runsPlugin(), cliTurnsPlugin, placementsPlugin] })
      yield* kernel.invoke(accountsAdd, { id: 'claude-a', kind: 'claude' })
      yield* kernel.invoke(accountsAdd, { id: 'codex-a', kind: 'codex' })
      for (const thread of ['works', 'waits']) yield* kernel.invoke(accountsSelect, { kind: 'claude', thread })
      // This thread ran on Codex before.
      yield* kernel.invoke(accountsSelect, { kind: 'codex', thread: 'works' })
      for (const threadId of ['works', 'waits'])
        yield* kernel.invoke(runsStart, { kind: 'agent.external.claude-code', input: {}, threadId, runId: `turn-${threadId}` })

      assert.deepStrictEqual(yield* kernel.invoke(accountsWorking, {}), [{ account: 'claude-a', threads: ['works'] }])
    }),
  )

  // Seen 2026-12-24: a thread kept on a spent account by hand named that one everywhere while another account answered.
  it.effect("names the account that stands in for a person's choice, until they choose again", () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel({ plugins: [runsPlugin(), namedCliTurnsPlugin] })
      yield* kernel.invoke(accountsAdd, { id: 'chosen', kind: 'claude' })
      yield* kernel.invoke(accountsAdd, { id: 'other', kind: 'claude' })
      const choose = kernel.invoke(accountsUseForThread, { thread: 'works', account: 'chosen' })
      const thread = kernel.invoke(accountsThread, { thread: 'works' }).pipe(Effect.map(found => found.accounts))
      const chosen = { kind: 'claude' as const, account: 'chosen', pinned: true }
      yield* choose
      assert.deepStrictEqual(yield* thread, [chosen], 'no turn yet')
      yield* TestClock.adjust('1 minute')
      yield* kernel.invoke(runsStart, {
        kind: 'agent.external.claude-code',
        input: { agent: 'claude-code', account: 'other' },
        threadId: 'works',
        runId: 'turn-works',
      })

      assert.deepStrictEqual(yield* thread, [{ ...chosen, standIn: 'other' }])
      assert.deepStrictEqual(yield* kernel.invoke(accountsWorking, {}), [{ account: 'other', threads: ['works'] }])
      yield* TestClock.adjust('1 minute')
      yield* choose
      assert.deepStrictEqual(yield* thread, [chosen], 'the last turn is older than the new choice')
    }),
  )

  // One working thread drew a badge of 1 on two accounts while the bar said "1 at work".
  it.effect("counts a thread of NOTREcode's own agent once, under the account that serves its model", () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel({ plugins: [runsPlugin(), ownTurnsPlugin] })
      yield* kernel.invoke(accountsAdd, { id: 'claude-a', kind: 'claude' })
      yield* kernel.invoke(accountsAdd, { id: 'mistral-a', kind: 'api', provider: 'mistral', secret: 'secret:MISTRAL_A' })
      for (const thread of ['served', 'unserved']) {
        yield* kernel.invoke(accountsSelect, { kind: 'claude', thread })
        yield* kernel.invoke(accountsSelect, { kind: 'api', provider: 'mistral', thread }).pipe(withEnv({ MISTRAL_A: 'unused' }))
      }
      const start = (threadId: string, model: string) =>
        kernel.invoke(runsStart, { kind: 'fixture.own-turn', input: { agent: 'default', model }, threadId, runId: `turn-${threadId}` })
      yield* start('served', 'mistral/large')
      yield* start('unserved', 'scripted/demo')

      const working = yield* kernel.invoke(accountsWorking, {})
      assert.deepStrictEqual(
        working.flatMap(entry => (entry.threads.includes('served') ? [entry.account] : [])),
        ['mistral-a'],
      )
      assert.lengthOf(
        working.filter(entry => entry.threads.includes('unserved')),
        1,
        'a model no routed account serves still counts once',
      )
    }),
  )

  it.effect('answers no account working when nothing runs', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel({ plugins: [runsPlugin()] })
      yield* kernel.invoke(accountsAdd, { id: 'first', kind: 'claude' })
      yield* kernel.invoke(accountsSelect, { kind: 'claude', thread: 'a' })
      assert.deepStrictEqual(yield* kernel.invoke(accountsWorking, {}), [])
    }),
  )
})
