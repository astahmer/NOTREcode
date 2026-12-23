import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { modelsPlugin, scriptedModels } from '@notrecode/models'
import { DecisionCallers, decisionCallers } from '@notrecode/runtime-contracts/decision-advice'
import { Effect, Schema } from 'effect'
import { decidePlugin } from '../src/index.ts'

const alice: Invocation = { participant: { id: 'alice', kind: 'human' }, scope: {}, correlationId: 'test' }

const post = defineOperation({
  id: 'notes.post',
  kind: 'mutation',
  description: 'Posts a note. Runs only when the user asked.',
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
})
