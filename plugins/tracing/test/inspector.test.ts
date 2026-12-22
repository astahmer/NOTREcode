import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { invoke } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { activity, runKind, runsPlugin, runsStart } from '@notrecode/runs'
import { Duration, Effect, Layer, Ref, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { decisionRing } from '@notrecode/decisions'
import { makeDecisionsPlugin } from '@notrecode/decisions/plugin'
import { memoryUsageStore } from '@notrecode/usage/store'
import { usagePlugin } from '@notrecode/usage'
import { runsInspect } from '../src/traces-contracts.ts'
import { whyOf } from '../src/inspector.ts'
import { makeTracingPlugin } from '../src/tracing-plugin.ts'
import { asBuilder, chatInvoke, chatPlugin } from './fixtures.ts'

/** Run kind `inspect.chat`: one journaled activity that asks the scripted model (which records usage) behind a guard. */
const chatRun = definePlugin({
  id: 'chat-run',
  version: '1.0.0',
  setup: Effect.succeed([
    contribute(chatInvoke).admit({ name: 'gate', guard: () => Effect.succeed(Verdict.allow) }),
    ...runKind({
      kind: 'inspect.chat',
      description: 'Asks the scripted model once.',
      input: Schema.Struct({ prompt: Schema.String }),
      output: Schema.Struct({ answer: Schema.String }),
      run: input =>
        Effect.map(activity('ask', invoke(chatInvoke, { prompt: input.prompt, costMicros: 7 }).pipe(Effect.orDie), { output: Schema.String }), answer => ({
          answer,
        })),
    }),
  ]),
})

const plugins = [makeTracingPlugin({ store: {} }), runsPlugin(), usagePlugin, makeDecisionsPlugin({ allowed: { sampleRate: 1 } }), chatPlugin, chatRun]

/** One model change as `threads.model` answers it: the change, the run whose model call answered on it and when. */
interface ThreadChange {
  /** `threads.model` answers the provider too; the inspector decodes past it rather than importing threads. */
  readonly from: { readonly model: string; readonly provider: string; readonly effort: string | null } | null
  readonly to: { readonly model: string; readonly provider: string; readonly effort: string | null }
  readonly reason: string
  readonly detail: string | null
  readonly by: string | null
  readonly runId: string | null
  readonly at: number
}

/** `threads.model` as the threads plugin declares it; the inspector joins it by operation id, never by import. */
const threadModel = defineOperation({
  id: 'threads.model',
  kind: 'query',
  description: 'The model a thread runs on and every change it recorded, as the threads plugin answers it.',
  input: Schema.Struct({ thread: Schema.String }),
  output: Schema.Unknown,
})

/**
 * A stand-in for the threads plugin: it answers the changes this test put in the ref, so the join is by run id alone.
 * The real plugin is not in this kernel, and the inspector must not need it to be.
 */
const threadModelPlugin = (changes: Ref.Ref<ReadonlyArray<ThreadChange>>) =>
  definePlugin({
    id: 'thread-model',
    version: '1.0.0',
    operations: [threadModel],
    setup: Effect.succeed([
      contribute(threadModel).impl({ name: 'thread-changes', run: () => Effect.map(Ref.get(changes), recorded => ({ changes: recorded })) }),
    ]),
  })

const pluginsWith = (changes: Ref.Ref<ReadonlyArray<ThreadChange>>) => [...plugins, threadModelPlugin(changes)]

describe('runs.inspect', () => {
  it('says why the model changed, and marks a choice an earlier run made', () => {
    const change = (reason: string, detail: string | null = null, by: string | null = null) => ({ reason, detail, by })
    assert.strictEqual(whyOf(change('initial'), true), "the thread's first answer")
    assert.strictEqual(whyOf(change('selected', null, 'alice'), true), 'picked by alice')
    assert.strictEqual(whyOf(change('selected'), true), 'picked by a setting')
    assert.strictEqual(whyOf(change('effort'), true), 'reasoning effort changed')
    assert.strictEqual(whyOf(change('failover', 'rate limited (429)'), true), 'failover from the requested model: rate limited (429)')
    assert.strictEqual(whyOf(change('failover'), true), 'failover from the requested model: no reason recorded')
    assert.strictEqual(whyOf(change('restored'), true), 'back on the requested model after a failover')
    assert.strictEqual(whyOf(change('handoff'), true), 'handoff')
    assert.strictEqual(whyOf(change('effort'), false), 'reasoning effort changed (earlier in the thread)')
  })

  it.effect('joins the run journal, the span trees that drove it, the verdicts they met and the usage they recorded', () =>
    Effect.gen(function* () {
      const suite = pluginsWith(yield* Ref.make<ReadonlyArray<ThreadChange>>([]))
      const runId = yield* Effect.scoped(
        Effect.gen(function* () {
          const kernel = yield* makeKernel(suite)
          const run = yield* kernel.invoke(runsStart, { kind: 'inspect.chat', input: { prompt: 'hello' }, threadId: 'th-1' }).pipe(asBuilder)

          return run.runId
        }),
      )
      const kernel = yield* makeKernel(suite)
      const inspection = yield* kernel.invoke(runsInspect, { runId }).pipe(asBuilder)
      assert.deepStrictEqual(inspection.missing, [])
      assert.include(inspection.run, { runId, kind: 'inspect.chat', state: 'completed', threadId: 'th-1' })
      assert.isNotNull(inspection.run.planIdentity)
      assert.isTrue(inspection.timeline.some(entry => entry.kind === 'activity' && entry.name === 'ask'))
      const names = inspection.traces.flatMap(trace => trace.tree.map(span => `${span.indent}${span.name}`))
      assert.deepStrictEqual(names, [
        'op runs.start',
        '  run start',
        '    op runs.kinds',
        '    op runs.drive',
        '      run drive',
        '        op runs.body',
        '          run activity',
        '            op chat.invoke',
        '              op usage.record',
      ])
      assert.deepStrictEqual(
        inspection.traces.map(trace => trace.runId),
        [runId],
      )
      assert.deepStrictEqual(
        inspection.decisions.map(entry => [entry.operationId, entry.contribution, entry.verdict._tag]),
        [
          // `runs.start` carries the kind's grant guard, so every start records its verdict in the run's span tree.
          ['runs.start', 'runs/granted-kind', 'Allow'],
          ['chat.invoke', 'chat-run/gate', 'Allow'],
        ],
      )
      assert.deepStrictEqual(
        inspection.usage?.map(group => [group.key, group.calls, group.costMicros]),
        [['scripted-1', 1, 7]],
      )
    }).pipe(Effect.provide(Layer.mergeAll(memoryUsageStore, decisionRing(), SqliteClient.layer({ filename: ':memory:' })))),
  )

  it.effect('names the model the run answered on and why', () =>
    Effect.gen(function* () {
      const changes = yield* Ref.make<ReadonlyArray<ThreadChange>>([])
      const suite = pluginsWith(changes)
      const first = yield* Effect.scoped(
        Effect.gen(function* () {
          const kernel = yield* makeKernel(suite)
          const run = yield* kernel.invoke(runsStart, { kind: 'inspect.chat', input: { prompt: 'hello' }, threadId: 'th-1' }).pipe(asBuilder)

          return run.runId
        }),
      )
      yield* Ref.set(changes, [
        { from: null, to: { model: 'scripted/one', provider: 'scripted', effort: null }, reason: 'initial', detail: null, by: null, runId: 'older', at: 1 },
        {
          from: { model: 'scripted/one', provider: 'scripted', effort: null },
          to: { model: 'scripted/two', provider: 'scripted', effort: null },
          reason: 'failover',
          detail: 'rate limited (429)',
          by: null,
          runId: first,
          at: 2,
        },
        {
          from: { model: 'scripted/two', provider: 'scripted', effort: null },
          to: { model: 'scripted/one', provider: 'scripted', effort: null },
          reason: 'restored',
          detail: null,
          by: null,
          runId: 'later',
          at: Number.MAX_SAFE_INTEGER,
        },
      ])
      const kernel = yield* makeKernel(suite)
      const inspection = yield* kernel.invoke(runsInspect, { runId: first }).pipe(asBuilder)
      assert.deepStrictEqual(inspection.missing, [])
      assert.deepStrictEqual(inspection.model, {
        model: 'scripted/two',
        effort: null,
        why: 'failover from the requested model: rate limited (429)',
      })
      assert.deepStrictEqual(inspection.modelChanges, [
        { from: 'scripted/one', to: 'scripted/two', reason: 'failover', detail: 'rate limited (429)', by: null, at: 2 },
      ])
      // A run of the same thread that answered on no model of its own reads the thread's model as it stood when it
      // settled, and says the choice was made earlier in the thread. It starts one millisecond after the first answer,
      // before the failover was recorded, so the thread's model as it stood is still `scripted/one`.
      yield* TestClock.adjust(Duration.millis(1))
      const second = yield* Effect.scoped(
        Effect.gen(function* () {
          const later = yield* makeKernel(suite)
          const run = yield* later.invoke(runsStart, { kind: 'inspect.chat', input: { prompt: 'again' }, threadId: 'th-1' }).pipe(asBuilder)

          return run.runId
        }),
      )
      const earlier = yield* kernel.invoke(runsInspect, { runId: second }).pipe(asBuilder)
      assert.deepStrictEqual(earlier.model, {
        model: 'scripted/one',
        effort: null,
        why: "the thread's first answer (earlier in the thread)",
      })
      assert.deepStrictEqual(earlier.modelChanges, [])
    }).pipe(Effect.provide(Layer.mergeAll(memoryUsageStore, decisionRing(), SqliteClient.layer({ filename: ':memory:' })))),
  )

  it.effect('an unavailable peer reads as the plugin to turn on', () =>
    Effect.gen(function* () {
      const runId = yield* Effect.scoped(
        Effect.gen(function* () {
          const kernel = yield* makeKernel(plugins)
          const run = yield* kernel.invoke(runsStart, { kind: 'inspect.chat', input: { prompt: 'hello' }, threadId: 'th-1' }).pipe(asBuilder)

          return run.runId
        }),
      )
      const kernel = yield* makeKernel([makeTracingPlugin({ store: {} }), runsPlugin(), usagePlugin, chatPlugin, chatRun])
      const inspection = yield* kernel.invoke(runsInspect, { runId }).pipe(asBuilder)
      assert.include(inspection.missing, 'decisions is off: notre plugins enable decisions')
      assert.include(inspection.missing, 'threads is off: notre plugins enable threads')
      assert.isFalse(inspection.missing.some(entry => entry.includes('ResolutionError')))
    }).pipe(Effect.provide(Layer.mergeAll(memoryUsageStore, decisionRing(), SqliteClient.layer({ filename: ':memory:' })))),
  )

  it.effect('a run nobody traced still answers, saying what is missing', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([makeTracingPlugin({ store: {} })])
      const inspection = yield* kernel.invoke(runsInspect, { runId: 'run-nope' })
      assert.deepStrictEqual(inspection.traces, [])
      assert.strictEqual(inspection.run.state, 'unknown')
      assert.isNull(inspection.model)
      assert.deepStrictEqual(inspection.modelChanges, [])
      assert.lengthOf(inspection.missing, 3)
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ':memory:' }))),
  )
})
