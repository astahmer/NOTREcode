// @vitest-environment happy-dom
import { SqliteClient } from '@effect/sql-sqlite-node'
import { Component } from '@effect/ui'
import { HtmlPlay } from '@effect/ui/html/testing'
import { Locator, TestHost } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runKind, runsPlugin, runsStart } from '@notrecode/runs'
import { LoadRunTrace, LoadRuns, RunsNoDeps } from '@notrecode/runs/ui/runs'
import type { TransportClient } from '@notrecode/transport/client'
import { IslandEvents } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Layer, Schema, Stream } from 'effect'
import { memoryUsageStore } from '@notrecode/usage/store'
import { usagePlugin } from '@notrecode/usage'
import { tracesList } from '../src/traces-contracts.ts'
import { makeTracingPlugin } from '../src/tracing-plugin.ts'
import { asBuilder, chatInvoke, chatPlugin } from './fixtures.ts'

/**
 * The Runs panel's "open this run's trace", against the real trace store: a run's spans are looked up the way the Traces
 * panel finds them, so a run whose spans carry its thread and its lifetime but not its run id — the shape a turn has in a
 * real installation, where `run.id` sits on `runs.drive` and every span the run's own work recorded has none — opens the
 * trace of its thread instead of claiming tracing was off. The one honest "tracing was off" is a server that serves no
 * trace store.
 */

/** The thread the run drives and its spans are scoped to. */
const thread = 'th-1'

/** A run kind whose body traces nothing in the kernel that starts it: its spans come from the work it does, not its engine. */
const noopTurn = definePlugin({
  id: 'panel-run',
  version: '1.0.0',
  setup: Effect.succeed([
    ...runKind({
      kind: 'panel.chat',
      description: 'A turn whose stored spans carry its thread, never its run id.',
      input: Schema.Struct({}),
      output: Schema.Struct({ answer: Schema.String }),
      run: () => Effect.succeed({ answer: 'ok' }),
    }),
  ]),
})

/** The page's connection, over a real kernel instead of a socket: every call is the operation the kernel serves. */
const connection = (kernel: KernelShape): TransportClient => ({
  participant: { id: 'local', kind: 'human' },
  invoke: (operation, input) => kernel.invoke(operation, input),
  invokeById: (operation, input) => kernel.invokeEncoded(operation, input),
  stream: (operation, input) => kernel.stream(operation, input),
  generations: Stream.empty,
  status: Stream.empty,
  nextAttempt: Stream.empty,
  retryNow: Effect.void,
  protocol: Effect.succeed(2),
  backlog: Effect.succeed({ streams: 0, queued: 0 }),
})

/** The panel as the page mounts it: its two reads run on the page's connection. */
const panelOn = () => RunsNoDeps.pipe(Component.provide([LoadRuns.layer, LoadRunTrace.layer]))

/** The panel mounted the way the page mounts it, over a real kernel as the page's connection. */
const open = (kernel: KernelShape) =>
  HtmlPlay.make(panelOn(), {}).pipe(Effect.provide(TestHost.layer()), Effect.provideService(KernelClient, KernelClient.of(connection(kernel))))

/** One run of that kind, started by a kernel without tracing: the engine's `runs.drive` span is not stored here. */
const startedRun = Effect.scoped(
  Effect.gen(function* () {
    const kernel = yield* makeKernel([runsPlugin(), noopTurn])
    const run = yield* kernel.invoke(runsStart, { kind: 'panel.chat', input: {}, threadId: thread }).pipe(asBuilder)

    return run.runId
  }),
)

/** The work of that run, traced by a kernel that has tracing on: spans of its thread, none of them naming the run. */
const tracedWork = Effect.scoped(
  Effect.gen(function* () {
    const kernel = yield* makeKernel([makeTracingPlugin({ store: {} }), usagePlugin, chatPlugin])
    yield* kernel.invoke(chatInvoke, { prompt: 'hello', costMicros: 1 }).pipe(asBuilder)
  }),
)

const services = Layer.mergeAll(memoryUsageStore, SqliteClient.layer({ filename: ':memory:' }))

describe('opening a run’s trace from the Runs panel', () => {
  it.effect('a run whose spans carry no run id opens the newest trace of its thread, and never claims tracing was off', () =>
    Effect.gen(function* () {
      const runId = yield* startedRun
      yield* tracedWork
      const kernel = yield* makeKernel([makeTracingPlugin({ store: {} }), runsPlugin(), noopTurn])
      const { traces } = yield* kernel.invoke(tracesList, { limit: 10 })
      // The premise: the store holds the run's spans, and not one of them names the run (what a real installation has).
      assert.deepStrictEqual(
        traces.map(trace => [trace.runId, trace.thread]),
        [[null, thread]],
      )
      const traceId = traces[0]?.traceId ?? ''
      const play = yield* open(kernel)
      yield* play.expect(Locator.attr('data-run', runId)).toExist()
      yield* play.click(Locator.attr('data-run-trace', runId))
      assert.deepStrictEqual(play.root.emitted, [IslandEvents.OpenPanel({ kind: 'traces', params: { trace: traceId } })])
      yield* play.expect(Locator.attr('data-runs-notice')).toBeAbsent()
    }).pipe(Effect.provide(services)),
  )

  it.effect('a run the store kept nothing of says so, whether or not the panel’s own reads are stored yet', () =>
    Effect.gen(function* () {
      const runId = yield* startedRun
      const kernel = yield* makeKernel([makeTracingPlugin({ store: {} }), runsPlugin(), noopTurn])
      const play = yield* open(kernel)
      yield* play.expect(Locator.attr('data-run', runId)).toExist()
      yield* play.click(Locator.attr('data-run-trace', runId))
      yield* play.expect(Locator.attr('data-runs-notice')).toHaveText(/The store kept no span of this run, and tracing is on/)
    }).pipe(Effect.provide(services)),
  )

  it.effect('with no trace store at all, the panel says tracing was off while the run ran', () =>
    Effect.gen(function* () {
      const runId = yield* startedRun
      const kernel = yield* makeKernel([runsPlugin(), noopTurn])
      const play = yield* open(kernel)
      yield* play.expect(Locator.attr('data-run', runId)).toExist()
      yield* play.click(Locator.attr('data-run-trace', runId))
      yield* play.expect(Locator.attr('data-runs-notice')).toHaveText(/Tracing was off while this run ran: Settings › Traces enables it/)
    }).pipe(Effect.provide(services)),
  )
})
