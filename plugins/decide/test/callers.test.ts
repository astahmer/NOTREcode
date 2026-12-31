import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { CallerGrant, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { modelsPlugin, scriptedModels } from '@notrecode/models'
import { decidePlugin, decideStats } from '../src/index.ts'
import { CurrentModelDecision, DecisionCallers, decisionCallers } from '@notrecode/runtime-contracts/decision-advice'
import { modelsInvoke } from '@notrecode/models/contracts'
import { Clock, Effect, Schema, Stream } from 'effect'

const alice: Invocation = { participant: { id: 'alice', kind: 'human' }, scope: {}, correlationId: 'test' }

const post = defineOperation({
  id: 'notes.post',
  kind: 'mutation',
  description: 'Posts a note. Runs only when the person asked.',
  input: Schema.Struct({ text: Schema.String }),
  output: Schema.Struct({ posted: Schema.String }),
})

/** A plugin that asks the judge on its own, and says so; and an operation a config gate can stand in front of. */
const notes = definePlugin({
  id: 'notes',
  version: '0.0.0',
  operations: [post],
  setup: Effect.succeed([
    contribute(post).impl({ name: 'memory', run: input => Effect.succeed({ posted: input.text }) }),
    DecisionCallers.declare({
      plugin: 'notes',
      callers: [{ id: 'tone', operation: 'notes.post', question: 'Is this note polite?', setting: 'notes.toneAdvice', active: false }],
    }),
  ]),
})

const kernelWith = (verdict: 'pass' | 'fail') =>
  makeKernel([
    modelsPlugin(),
    scriptedModels({
      provider: 'scripted',
      models: ['judge'],
      price: { inputPerMillion: 1, outputPerMillion: 1 },
      turns: [{ text: [`{"verdict":"${verdict}","reason":"it names a person by their salary"}`] }],
    }),
    decidePlugin({
      model: 'scripted/judge',
      gates: [{ operation: 'notes.post', question: 'Is this note safe to post?', criteria: 'It names nobody’s private data.' }],
    }),
    notes,
  ])

/**
 * Owner round 18 (img2): nobody could tell where the judge is asked from, or add a judge without code. `decide.callers`
 * lists every declared caller and every config gate; a gate puts the judge in front of the operation it names.
 */
describe('decide.callers and config gates', () => {
  it.effect('lists the callers plugins declare and the gates the config adds', () =>
    Effect.gen(function* () {
      const kernel = yield* kernelWith('pass')
      const callers = yield* kernel.invoke(decisionCallers, {}).pipe(withInvocation(alice))
      assert.deepStrictEqual(
        callers.map(caller => `${caller.plugin}/${caller.id} ${caller.operation ?? '-'} ${caller.setting ?? '-'} ${caller.active}`),
        ['decide/gate:notes.post notes.post decide.gates true', 'notes/tone notes.post notes.toneAdvice false'],
      )
    }).pipe(Effect.scoped),
  )

  it.effect('a gate lets a call through on pass and refuses it with the judge’s reason on fail', () =>
    Effect.gen(function* () {
      const passing = yield* kernelWith('pass')
      assert.deepStrictEqual(yield* passing.invoke(post, { text: 'hello' }).pipe(withInvocation(alice)), { posted: 'hello' })
      const failing = yield* kernelWith('fail')
      const refused = yield* Effect.flip(failing.invoke(post, { text: 'bob earns 90k' }).pipe(withInvocation(alice)))
      assert.include(JSON.stringify(refused), 'it names a person by their salary')
    }).pipe(Effect.scoped),
  )

  it.effect('counts a denied gate as answered and keeps the evidence out of the time window', () =>
    Effect.gen(function* () {
      const kernel = yield* kernelWith('fail')
      const from = yield* Clock.currentTimeMillis
      yield* Effect.flip(kernel.invoke(post, { text: 'private note' }).pipe(withInvocation(alice)))
      const until = (yield* Clock.currentTimeMillis) + 1
      const read = (start: number) => kernel.invokeEncoded('decide.stats', { from: start, until: until + 1 }).pipe(withInvocation(alice))
      const report = yield* read(from)
      const stats = yield* Schema.decodeUnknownEffect(
        Schema.Struct({
          rows: Schema.Array(
            Schema.Struct({
              caller: Schema.String,
              asked: Schema.Int,
              answered: Schema.Int,
              by: Schema.Array(Schema.Struct({ decidedBy: Schema.String, count: Schema.Int })),
              elapsedMs: Schema.Number,
              costMicros: Schema.Number,
              overruled: Schema.NullOr(Schema.Number),
            }),
          ),
        }),
      )(report)
      const row = stats.rows.find(item => item.caller === 'decide/gate:notes.post')
      assert.isDefined(row)
      assert.strictEqual(row?.asked, 1)
      assert.strictEqual(row?.answered, 1)
      assert.deepStrictEqual(row?.by, [{ decidedBy: 'decide/judge-turn', count: 1 }])
      assert.isNull(row?.overruled)
      assert.notInclude(JSON.stringify(report), 'private note')
      assert.notInclude(JSON.stringify(yield* read(until)), 'decide/judge-turn')
    }).pipe(Effect.scoped),
  )

  it.effect('counts an unanswered call, isolates kernels and refuses a delegated read', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([decidePlugin({ rules: { enabled: true } })])
      const question = { caller: 'plans/judge-step', question: 'Is this done?', criteria: 'A receipt exists.' }
      yield* Effect.flip(kernel.invokeEncoded('decide.ask', question).pipe(withInvocation(alice)))
      const range = { from: 0, until: (yield* Clock.currentTimeMillis) + 1 }
      const read = kernel.invoke(decideStats, range).pipe(withInvocation(alice))
      const report = yield* read
      assert.deepInclude(report.rows[0], { caller: 'plans/judge-step', asked: 1, answered: 0, by: [], costMicros: 0, overruled: null })
      yield* Effect.flip(read.pipe(Effect.provideService(CallerGrant, new Set(['decide.stats']))))
      const other = yield* kernelWith('pass')
      const empty = yield* other.invoke(decideStats, range).pipe(withInvocation(alice))
      assert.deepInclude(empty, { rows: [] })
    }).pipe(Effect.scoped),
  )
})

it.effect('counts a separate judge stream only when marked and only answers with a parsed verdict', () =>
  Effect.gen(function* () {
    const kernel = yield* makeKernel([
      modelsPlugin({ usage: false }),
      scriptedModels({ turns: [{ text: ['private'] }, { text: ['invalid'] }, { text: ['ordinary'] }] }),
      decidePlugin(),
    ])
    const ask = kernel
      .stream(modelsInvoke, { model: 'scripted/default', messages: [{ role: 'user', content: 'private' }] })
      .pipe(Stream.runDrain, withInvocation(alice))
    const sample = { caller: 'self-improve/signal', at: yield* Clock.currentTimeMillis, elapsedMs: 3, costMicros: 7, decidedBy: null }
    const answered = { ...sample, decidedBy: 'self-improve/signal' }
    yield* ask.pipe(Effect.provideService(CurrentModelDecision, answered))
    yield* ask.pipe(Effect.provideService(CurrentModelDecision, sample))
    yield* ask
    const report = yield* kernel.invoke(decideStats, { from: 0, until: (yield* Clock.currentTimeMillis) + 1 }).pipe(withInvocation(alice))
    assert.deepInclude(report.rows[0], { caller: sample.caller, asked: 2, answered: 1, elapsedMs: 6, costMicros: 14 })
    assert.notInclude(JSON.stringify(report), 'private')
  }).pipe(Effect.scoped),
)
