import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent } from '@notrecode/kernel-test/invocation'
import { activity, awaitTimer, runKind, runsPlugin, runsStart, runsTimeline, runsWatch, RunStates } from '@notrecode/runs'
import { Effect, Layer, Schema, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { type UsageRecordInput, usageRecord, usageReport } from '@notrecode/runtime-contracts/usage'
import { usageThread, usageThreadRoutes, usageThreadTiming } from '../src/usage-contracts.ts'
import { memoryUsageStore, UsageStore } from '../src/usage-store.ts'
import { sqlUsageStore } from '../src/usage-store-sql.ts'
import { usagePlugin } from '../src/usage-plugin.ts'
import { asBuilder } from './fixtures.ts'

/**
 * `usage.thread`: the meter line's figures as one read, so the web, `notre usage thread` and an agent get the same
 * numbers. Turns are counted from the runs plugin's journal; steps, tokens, cache hit and cost from the usage store.
 */

/** A stand-in agent turn: a run of the kind the agent loop starts, which does nothing but finish. */
const turns = definePlugin({
  id: 'turns',
  version: '1.0.0',
  setup: Effect.succeed(
    runKind({
      kind: 'agent.turn',
      description: 'One scripted turn.',
      input: Schema.Struct({}),
      output: Schema.Struct({}),
      run: () => Effect.succeed({}),
    }),
  ),
})

const call = (overrides: Partial<UsageRecordInput>): UsageRecordInput => ({
  provider: 'scripted',
  model: 'small',
  inputTokens: 100,
  outputTokens: 20,
  cachedTokens: 40,
  cacheWriteTokens: 0,
  costMicros: 1_500,
  measured: true,
  ...overrides,
})

const stores: ReadonlyArray<readonly [string, () => Layer.Layer<UsageStore, unknown>]> = [
  ['memory', () => memoryUsageStore],
  ['sql', () => sqlUsageStore.pipe(Layer.provide(SqliteClient.layer({ filename: ':memory:' })))],
]

describe.each(stores)('usage.thread on the %s store', (_, store) => {
  it.effect("counts a thread's turns from the runs journal and totals its recorded calls", () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([runsPlugin(), turns, usagePlugin])
      for (const threadId of ['th-1', 'th-1', 'th-2']) yield* kernel.invoke(runsStart, { kind: 'agent.turn', input: {}, threadId }).pipe(asBuilder)
      yield* kernel.invoke(usageRecord, call({ thread: 'th-1' }))
      yield* kernel.invoke(usageRecord, call({ thread: 'th-1', inputTokens: 300, cachedTokens: 260, costMicros: 500 }))
      yield* kernel.invoke(usageRecord, call({ thread: 'th-2', costMicros: 9_999 }))

      assert.deepStrictEqual(yield* kernel.invoke(usageThread, { threadId: 'th-1' }), {
        turns: 2,
        steps: 2,
        tokens: 440,
        // 300 of 400 input tokens came from the cache.
        cacheHit: 75,
        costMicros: 2_000,
        // The Token usage popover's rows: what the cache did not serve, what it served, what was written into it, output.
        uncachedInputTokens: 100,
        cachedInputTokens: 300,
        cacheWriteTokens: 0,
        outputTokens: 40,
        tokensPerSecond: null,
      })
      // A thread nothing ran in costs nothing yet, and has no cache rate to show.
      assert.deepStrictEqual(yield* kernel.invoke(usageThread, { threadId: 'th-none' }), {
        turns: 0,
        steps: 0,
        tokens: 0,
        cacheHit: null,
        costMicros: 0,
        uncachedInputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        tokensPerSecond: null,
      })
    }).pipe(Effect.provide(Layer.merge(store(), SqliteClient.layer({ filename: ':memory:' })))),
  )

  // 2026-12-24: the count came from a list that stops at 1,000 runs, so a longer thread read "1,000 turns" for good.
  it.effect('counts every turn of a thread that ran more than a list answers', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([runsPlugin(), turns, usagePlugin])
      yield* kernel.invoke(runsStart, { kind: 'agent.turn', input: {}, threadId: 'th-1' }).pipe(asBuilder)
      const sql = yield* SqlClient.SqlClient
      // 1,200 copies of that turn: starting as many would take seconds.
      const names = (yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('runs')`).map(column => column.name)
      const copied = names.map(name => (name === 'run_id' ? "'copy-' || n" : name)).join(', ')
      yield* sql.unsafe(`WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < 1200)
        INSERT INTO runs (${names.join(', ')}) SELECT ${copied} FROM runs, numbers`)

      assert.strictEqual((yield* kernel.invoke(usageThread, { threadId: 'th-1' })).turns, 1201)
    }).pipe(Effect.provide(Layer.merge(store(), SqliteClient.layer({ filename: ':memory:' })))),
  )

  // Owner 2026-12-11: at 99 % a whole percent hid whether a turn missed the cache by 1 % or 0.1 %.
  it.effect('reads the cache hit to two decimals', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([usagePlugin])
      yield* kernel.invoke(usageRecord, call({ thread: 'th-1', inputTokens: 3, cachedTokens: 2 }))
      assert.strictEqual((yield* kernel.invoke(usageThread, { threadId: 'th-1' })).cacheHit, 66.67)
    }).pipe(Effect.provide(store())),
  )

  // prompt-cache study 2026-12-18: a Claude Code turn records one row for all its requests, so steps read as turns.
  it.effect("counts a CLI turn's model requests as steps, not its one row", () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([usagePlugin])
      yield* kernel.invoke(usageRecord, call({ thread: 'th-1', modelCalls: 9 }))
      yield* kernel.invoke(usageRecord, call({ thread: 'th-1' }))
      assert.strictEqual((yield* kernel.invoke(usageThread, { threadId: 'th-1' })).steps, 10)
      const [group] = (yield* kernel.invoke(usageReport, { groupBy: 'thread', thread: 'th-1' })).groups
      assert.deepInclude(group, { calls: 2, modelCalls: 10 })
    }).pipe(Effect.provide(store())),
  )

  // Owner 2026-12-23: the line shows how fast the last answer came. The numbers are the recorded turn of
  // `claude-live/real-warm-steer`: 225 tokens in 1.9 s of model time, in a turn its tools stretched to 22 s.
  it.effect("reads the last turn's speed over the model's own time, and no speed for a turn nothing measured", () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([usagePlugin])
      const turn = (run: string, overrides: Partial<UsageRecordInput>) =>
        TestClock.adjust('1 second').pipe(
          Effect.andThen(kernel.invoke(usageRecord, call({ thread: 'th-1', purpose: 'agent', ...overrides }))),
          withInvocation(agent('agent:builder', { correlationId: run })),
        )
      const speed = kernel.invoke(usageThread, { threadId: 'th-1' }).pipe(Effect.map(answer => answer.tokensPerSecond))
      yield* turn('run-1', { outputTokens: 1_000, outputMs: 1_000, durationMs: 1_000 })
      yield* turn('run-2', { outputTokens: 225, outputMs: 1_873, durationMs: 22_146 })
      assert.strictEqual(yield* speed, 120.1)
      // A title written after the turn is not the turn, and neither is another thread's answer.
      yield* turn('run-title', { purpose: 'summary', outputTokens: 10, outputMs: 10 })
      yield* turn('run-other', { thread: 'th-2', outputTokens: 10, outputMs: 10 })
      assert.strictEqual(yield* speed, 120.1)
      // A turn of several requests counts them together.
      yield* turn('run-3', { outputTokens: 30, outputMs: 1_000 })
      yield* turn('run-3', { outputTokens: 70, outputMs: 1_000 })
      assert.strictEqual(yield* speed, 50)
      // Its time could not be told from its tools': unknown, neither 0 nor the speed of the turn before.
      yield* turn('run-4', { outputTokens: 500, durationMs: 20_000 })
      assert.isNull(yield* speed)
    }).pipe(Effect.provide(store())),
  )

  it.effect('without the runs plugin the turns are unknown, never a zero, and the usage figures still answer', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([usagePlugin])
      yield* kernel.invoke(usageRecord, call({ thread: 'th-1' }))
      assert.deepStrictEqual(yield* kernel.invoke(usageThread, { threadId: 'th-1' }), {
        turns: null,
        steps: 1,
        tokens: 120,
        cacheHit: 40,
        costMicros: 1_500,
        uncachedInputTokens: 60,
        cachedInputTokens: 40,
        cacheWriteTokens: 0,
        outputTokens: 20,
        tokensPerSecond: null,
      })
    }).pipe(Effect.provide(store())),
  )
})

/** A turn that runs two tools of 3 s and 2 s, as the agent loop names its tool steps in the run journal. */
const toolTurns = definePlugin({
  id: 'tool-turns',
  version: '1.0.0',
  setup: Effect.succeed(
    runKind({
      kind: 'agent.turn',
      description: 'One scripted turn with two tool calls.',
      input: Schema.Struct({}),
      output: Schema.Struct({}),
      run: () =>
        Effect.gen(function* () {
          yield* activity('step:0:tool:0:shell.run', TestClock.adjust('3 seconds'), { output: Schema.Void })
          yield* activity('step:1:tool:0:fs.read', TestClock.adjust('2 seconds'), { output: Schema.Void })

          return {}
        }),
    }),
  ),
})

describe.each(stores)('usage.threadTiming on the %s store', (_, store) => {
  it.effect('sums the time spent on the model and on tools, the average time to first token and the output speed', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([runsPlugin(), toolTurns, usagePlugin])
      yield* kernel.invoke(runsStart, { kind: 'agent.turn', input: {}, threadId: 'th-1' }).pipe(asBuilder)
      // 100 output tokens in 4 s of the model's own time, in calls their tools stretched to 24 s.
      yield* kernel.invoke(usageRecord, call({ thread: 'th-1', durationMs: 2_000, ttftMs: 500, outputMs: 1_500, outputTokens: 30 }))
      yield* kernel.invoke(usageRecord, call({ thread: 'th-1', durationMs: 22_000, ttftMs: 1_500, outputMs: 2_500, outputTokens: 70 }))
      // A turn whose time could not be told from its tools' adds to neither the model's time nor the speed.
      yield* kernel.invoke(usageRecord, call({ thread: 'th-1', durationMs: 20_000, outputTokens: 500 }))
      // An untimed call (a CLI that reports no timing) adds to no figure.
      yield* kernel.invoke(usageRecord, call({ thread: 'th-1', outputTokens: 999 }))
      yield* kernel.invoke(usageRecord, call({ thread: 'th-2', durationMs: 60_000, ttftMs: 100 }))

      const timing = yield* kernel.invoke(usageThreadTiming, { threadId: 'th-1' })
      // The two rows agree: the time shown, times the speed shown, is the 100 tokens written.
      assert.strictEqual(((timing.llmMs ?? 0) / 1_000) * (timing.tokensPerSecond ?? 0), 100)
      assert.deepStrictEqual(timing, {
        llmMs: 4_000,
        toolMs: 5_000,
        turnMs: 5_000,
        activeMs: 5_000,
        ttftMs: 1_000,
        tokensPerSecond: 25,
      })
      // Nothing timed is unknown, never a zero; the runs plugin answered, so no tool ran.
      assert.deepStrictEqual(yield* kernel.invoke(usageThreadTiming, { threadId: 'th-none' }), {
        llmMs: null,
        toolMs: 0,
        turnMs: 0,
        activeMs: 0,
        ttftMs: null,
        tokensPerSecond: null,
      })
    }).pipe(Effect.provide(Layer.merge(store(), SqliteClient.layer({ filename: ':memory:' })))),
  )

  it.effect('without the runs plugin the tool time is unknown and the model figures still answer', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([usagePlugin])
      yield* kernel.invoke(usageRecord, call({ thread: 'th-1', durationMs: 1_000, outputMs: 1_000, outputTokens: 50 }))
      // No time to first token was reported: the whole call counts as decoding.
      assert.deepStrictEqual(yield* kernel.invoke(usageThreadTiming, { threadId: 'th-1' }), {
        llmMs: 1_000,
        toolMs: null,
        turnMs: null,
        activeMs: null,
        ttftMs: null,
        tokensPerSecond: 50,
      })
    }).pipe(Effect.provide(store())),
  )
})

/** An external CLI turn: its CLI journals no tool step, it posts each call and result as messages under the run id. */
const cliTurns = definePlugin({
  id: 'cli-turns',
  version: '1.0.0',
  setup: Effect.succeed(
    runKind({
      kind: 'agent.external.claude-code',
      description: 'One scripted CLI turn.',
      input: Schema.Struct({}),
      output: Schema.Struct({}),
      run: () => Effect.succeed({}),
    }),
  ),
})

/** The thread's messages as the text view pages them: a 4 s call of the CLI turn, and a call of another run it ignores. */
const messagesListStub = defineOperation({
  id: 'messages.list',
  kind: 'query',
  description: 'A thread page for the tool time.',
  input: Schema.Struct({
    thread: Schema.String,
    limit: Schema.optionalKey(Schema.Number),
    view: Schema.optionalKey(Schema.String),
    cursor: Schema.optionalKey(Schema.Number),
    correlationId: Schema.optionalKey(Schema.String),
  }),
  output: Schema.Json,
})
const threadMessages = (runId: string) =>
  definePlugin({
    id: 'thread-messages',
    version: '1.0.0',
    operations: [messagesListStub],
    setup: Effect.succeed([
      contribute(messagesListStub).impl({
        name: 'stub',
        run: input =>
          Effect.succeed({
            messages: [
              { correlationId: runId, at: 1_000, parts: [{ _tag: 'ToolCall', callId: 'c1' }] },
              { correlationId: runId, at: 5_000, parts: [{ _tag: 'ToolResult', callId: 'c1' }] },
              { correlationId: 'other-run', at: 1_000, parts: [{ _tag: 'ToolCall', callId: 'c2' }] },
              { correlationId: 'other-run', at: 9_000, parts: [{ _tag: 'ToolResult', callId: 'c2' }] },
            ].filter(message => input.correlationId === undefined || message.correlationId === input.correlationId),
            next: null,
          }),
      }),
    ]),
  })

describe.each(stores)('usage.threadTiming of external CLI turns on the %s store', (_, store) => {
  // Owner 2026-12-11: Thread statistics had no Tool time on a thread of Claude Code turns.
  it.effect('adds the time from each call message to its result message', () =>
    Effect.gen(function* () {
      const runId = 'cli-run-1'
      const kernel = yield* makeKernel([runsPlugin(), cliTurns, threadMessages(runId), usagePlugin])
      yield* kernel.invoke(runsStart, { kind: 'agent.external.claude-code', input: {}, threadId: 'th-1', runId }).pipe(asBuilder)
      assert.strictEqual((yield* kernel.invoke(usageThreadTiming, { threadId: 'th-1' })).toolMs, 4_000)
    }).pipe(Effect.provide(Layer.merge(store(), SqliteClient.layer({ filename: ':memory:' })))),
  )
})

/** A turn that walks 5 s, waits 30 minutes for a timer, then ends: its wall time is mostly waiting. */
const waitingTurn = definePlugin({
  id: 'waiting-turn',
  version: '1.0.0',
  setup: Effect.succeed(
    runKind({
      kind: 'agent.turn',
      description: 'One scripted turn that waits on a durable timer.',
      input: Schema.Struct({}),
      output: Schema.Void,
      run: () =>
        Effect.gen(function* () {
          yield* activity('step:0:tool:0:shell.run', TestClock.adjust('3 seconds'), { output: Schema.Void })
          yield* activity('step:0:tool:1:fs.read', TestClock.adjust('2 seconds'), { output: Schema.Void })
          yield* awaitTimer({ duration: '30 minutes' })
        }),
    }),
  ),
})

describe.each(stores)('turn time excluding waits on the %s store', (_, store) => {
  it.effect('reports the active time of a turn that waited on a timer, and keeps its total', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([runsPlugin(), waitingTurn, usagePlugin])
      yield* kernel.invoke(runsStart, { kind: 'agent.turn', input: {}, threadId: 'th-1', runId: 'wait-1' }).pipe(asBuilder)
      yield* TestClock.adjust('30 minutes')
      yield* kernel.stream(runsWatch, { runId: 'wait-1' }).pipe(
        Stream.filter(event => event.event._tag === 'Lifecycle' && RunStates.isTerminal(event.event.state)),
        Stream.runHead,
      )
      const timeline = yield* kernel.invoke(runsTimeline, { runId: 'wait-1' })
      assert.strictEqual(timeline.waitingMs, 30 * 60_000, 'the timer wait is waiting, not runtime')
      assert.strictEqual(timeline.activeMs, 5_000, 'the 5 s of tool work is the active time')
      const timing = yield* kernel.invoke(usageThreadTiming, { threadId: 'th-1' })
      assert.strictEqual(timing.activeMs, 5_000)
      assert.strictEqual(timing.turnMs, 30 * 60_000 + 5_000, 'the total keeps the waited 30 minutes')
      assert.strictEqual(timing.toolMs, 5_000)
    }).pipe(Effect.provide(Layer.merge(store(), SqliteClient.layer({ filename: ':memory:' })))),
  )
})

/** The threads plugin's model history, as `usage.threadRoutes` reads it by id: `vibe/flash` at high effort, then low. */
const threadsModelStub = defineOperation({
  id: 'threads.model',
  kind: 'query',
  description: 'A thread model history for the route list.',
  input: Schema.Struct({ thread: Schema.String }),
  output: Schema.Struct({
    changes: Schema.Array(Schema.Struct({ to: Schema.Struct({ model: Schema.String, effort: Schema.NullOr(Schema.String) }), at: Schema.Number })),
  }),
})
const threadHistory = definePlugin({
  id: 'thread-history',
  version: '1.0.0',
  operations: [threadsModelStub],
  setup: Effect.succeed([
    contribute(threadsModelStub).impl({
      name: 'stub',
      run: () =>
        Effect.succeed({
          changes: [
            { to: { model: 'vibe/flash', effort: 'high' }, at: 0 },
            { to: { model: 'vibe/flash', effort: 'low' }, at: 60_000 },
          ],
        }),
    }),
  ]),
})

describe.each(stores)('usage.threadRoutes on the %s store', (_, store) => {
  it.effect('lists each account, model and effort a thread ran on, the newest first, with its span, calls and turns', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([runsPlugin(), turns, threadHistory, usagePlugin])
      yield* TestClock.adjust('1 second')
      yield* kernel.invoke(usageRecord, call({ thread: 'th-1', provider: 'vibe', model: 'flash', account: 'acc-a' }))
      yield* TestClock.adjust('1 second')
      yield* kernel.invoke(usageRecord, call({ thread: 'th-1', provider: 'vibe', model: 'flash', account: 'acc-a' }))
      yield* kernel.invoke(runsStart, { kind: 'agent.turn', input: {}, threadId: 'th-1' }).pipe(asBuilder)
      yield* TestClock.adjust('59 seconds')
      yield* kernel.invoke(usageRecord, call({ thread: 'th-1', provider: 'vibe', model: 'vibe/flash', account: 'acc-a' }))
      yield* kernel.invoke(usageRecord, call({ thread: 'th-2', provider: 'vibe', model: 'flash', account: 'acc-z' }))
      yield* TestClock.adjust('59 seconds')
      yield* kernel.invoke(usageRecord, call({ thread: 'th-1', provider: 'anthropic', model: 'anthropic/claude' }))
      yield* kernel.invoke(runsStart, { kind: 'agent.turn', input: {}, threadId: 'th-1' }).pipe(asBuilder)

      assert.deepStrictEqual((yield* kernel.invoke(usageThreadRoutes, { threadId: 'th-1' })).routes, [
        // No change names `anthropic/claude`: its effort is unknown, and a key call has no account.
        {
          account: null,
          provider: 'anthropic',
          model: 'anthropic/claude',
          effort: null,
          firstAt: 120_000,
          lastAt: 120_000,
          calls: 1,
          turns: 1,
          // The header's list reads "Turns 2": the second turn ended on this route.
          turnRanges: [{ from: 2, to: 2 }],
        },
        // The effort moved to low at one minute: the same account and model is a route of its own.
        { account: 'acc-a', provider: 'vibe', model: 'vibe/flash', effort: 'low', firstAt: 61_000, lastAt: 61_000, calls: 1, turns: 0, turnRanges: [] },
        {
          account: 'acc-a',
          provider: 'vibe',
          model: 'vibe/flash',
          effort: 'high',
          firstAt: 1_000,
          lastAt: 2_000,
          calls: 2,
          turns: 1,
          turnRanges: [{ from: 1, to: 1 }],
        },
      ])
      assert.deepStrictEqual((yield* kernel.invoke(usageThreadRoutes, { threadId: 'th-none' })).routes, [])
    }).pipe(Effect.provide(Layer.merge(store(), SqliteClient.layer({ filename: ':memory:' })))),
  )

  it.effect('without the threads and runs plugins a route has no effort and its turns are unknown', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([usagePlugin])
      yield* kernel.invoke(usageRecord, call({ thread: 'th-1', account: 'acc-a' }))
      assert.deepStrictEqual((yield* kernel.invoke(usageThreadRoutes, { threadId: 'th-1' })).routes, [
        { account: 'acc-a', provider: 'scripted', model: 'scripted/small', effort: null, firstAt: 0, lastAt: 0, calls: 1, turns: null, turnRanges: [] },
      ])
    }).pipe(Effect.provide(store())),
  )
})
