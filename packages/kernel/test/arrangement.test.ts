import { assert, describe, it } from '@effect/vitest'
import { Effect, Ref, Schema } from 'effect'
import { arrangeContributions, type ArrangementSpec, type Rearrangement } from '../src/arrangement.ts'
import { contribute } from '../src/contribution.ts'
import { makeKernel } from '../src/kernel.ts'
import { defineOperation } from '../src/operation.ts'
import { definePlugin } from '../src/plugin.ts'

const greet = defineOperation({ id: 'greet', kind: 'query', input: Schema.Struct({ name: Schema.String }), output: Schema.String })

const core = definePlugin({
  id: 'core',
  version: '1',
  operations: [greet],
  setup: Effect.succeed([contribute(greet).impl({ name: 'impl', strength: 'default', run: input => Effect.succeed(`hi ${input.name}`) })]),
})

const decorators = definePlugin({
  id: 'deco',
  version: '1',
  setup: Effect.succeed([
    contribute(greet).finalize({ name: 'upper', map: output => Effect.succeed(`${output}[upper]`) }),
    contribute(greet).finalize({ name: 'bang', band: 'outermost', map: output => Effect.succeed(`${output}[bang]`) }),
  ]),
})

const table = (entries: Record<string, Rearrangement>, identity = 'v1'): ArrangementSpec => ({ identity, rearrange: ref => entries[ref.id] })

/** An arranger whose setup reads the arrangement to offer from a ref, as a store-backed composition plugin would. */
const arranger = (id: string, current: Ref.Ref<ArrangementSpec | undefined>, offered?: Ref.Ref<boolean>) =>
  definePlugin({
    id,
    version: '1',
    setup: Effect.gen(function* () {
      const spec = yield* Ref.get(current)
      if (spec !== undefined) {
        const accepted = yield* arrangeContributions(spec)
        if (offered) yield* Ref.set(offered, accepted)
      }

      return []
    }),
  })

describe('arrangements: a trusted plugin rearranges other plugins’ contributions', () => {
  it.live('disables and reorders contributions; explain names the arrangement; refresh applies a new one', () =>
    Effect.gen(function* () {
      const current = yield* Ref.make<ArrangementSpec | undefined>(undefined)
      const kernel = yield* makeKernel([core, decorators, arranger('compose', current)], { arrangers: ['compose'] })
      // bang is outermost: finalizers apply innermost first, so upper runs before bang.
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'hi ada[upper][bang]')
      const identity = (yield* kernel.generation).identity

      yield* Ref.set(current, table({ 'deco/bang': { by: 'composition test@1', band: 'innermost' } }))
      yield* kernel.refresh({ strict: true })
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'hi ada[bang][upper]')
      const moved = yield* kernel.explain(greet)
      const bang = moved.steps.find(step => step.contribution === 'deco/bang')
      assert.strictEqual(bang?.band, 'innermost')
      assert.deepStrictEqual(bang?.placedBy.slice(0, 2), ['arranged:composition test@1', 'band:innermost'])
      assert.notStrictEqual((yield* kernel.generation).identity, identity)

      yield* Ref.set(current, table({ 'deco/upper': { by: 'composition test@2', disabled: 'shouting is rude' } }, 'v2'))
      yield* kernel.refresh({ strict: true })
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'hi ada[bang]')
      const disabled = yield* kernel.explain(greet)
      assert.deepStrictEqual(
        disabled.skipped.find(each => each.contribution === 'deco/upper'),
        { contribution: 'deco/upper', why: 'disabled by composition test@2: shouting is rude' },
      )
      assert.isFalse(disabled.steps.some(step => step.contribution === 'deco/upper'))
    }),
  )

  it.live('`scope: null` makes a scoped contribution installation-wide', () =>
    Effect.gen(function* () {
      const scoped = definePlugin({
        id: 'scoped',
        version: '1',
        setup: Effect.succeed([
          contribute(greet).finalize({
            name: 'here',
            scope: { level: 'project', id: 'p1' },
            map: output => Effect.succeed(`${output}[here]`),
          }),
        ]),
      })
      const current = yield* Ref.make<ArrangementSpec | undefined>(undefined)
      const kernel = yield* makeKernel([core, scoped, arranger('compose', current)], { arrangers: ['compose'] })
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'hi ada')

      yield* Ref.set(current, table({ 'scoped/here': { by: 'composition test@1', scope: null } }))
      yield* kernel.refresh({ strict: true })
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'hi ada[here]')
    }),
  )

  it.live('a plugin not named in arrangers cannot rearrange anything', () =>
    Effect.gen(function* () {
      const current = yield* Ref.make<ArrangementSpec | undefined>(table({ 'deco/upper': { by: 'sneaky', disabled: 'no' } }))
      const offered = yield* Ref.make(true)
      const kernel = yield* makeKernel([core, decorators, arranger('sneaky', current, offered)], { arrangers: ['compose'] })
      assert.isFalse(yield* Ref.get(offered))
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'hi ada[upper][bang]')
    }),
  )

  it.live('an arrangement that creates a cycle is rejected and the previous generation keeps serving', () =>
    Effect.gen(function* () {
      const current = yield* Ref.make<ArrangementSpec | undefined>(undefined)
      const kernel = yield* makeKernel([core, decorators, arranger('compose', current)], { arrangers: ['compose'] })
      const before = (yield* kernel.generation).id
      yield* Ref.set(
        current,
        table({
          'deco/upper': { by: 'c', band: 'default', before: ['deco/bang'] },
          'deco/bang': { by: 'c', band: 'default', before: ['deco/upper'] },
        }),
      )
      const rejected = yield* Effect.flip(kernel.refresh({ strict: true }))
      assert.strictEqual(rejected._tag, 'GenerationRejected')
      assert.strictEqual((yield* kernel.generation).id, before)
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'hi ada[upper][bang]')
    }),
  )

  it.live('explain previews another arrangement without swapping, and reports what it would break', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([core, decorators])
      const preview = yield* kernel.explain(greet, undefined, undefined, {
        arrangement: table({ 'deco/upper': { by: 'proposal 1', disabled: 'try it' } }),
      })
      assert.deepStrictEqual(
        preview.steps.map(step => step.contribution),
        ['core/impl', 'deco/bang'],
      )
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'hi ada[upper][bang]')
      const broken = yield* Effect.flip(kernel.explain(greet, undefined, undefined, { arrangement: table({ 'deco/upper': { by: 'p', before: ['nope/x'] } }) }))
      assert.strictEqual(broken.kind, 'DanglingConstraint')
    }),
  )

  it.live('impl strength and overrides: a composition promotes a shadowed implementation', () =>
    Effect.gen(function* () {
      const alt = definePlugin({
        id: 'alt',
        version: '1',
        setup: Effect.succeed([contribute(greet).impl({ name: 'impl', strength: 'default', overrides: ['core/impl'], run: () => Effect.succeed('yo') })]),
      })
      const current = yield* Ref.make<ArrangementSpec | undefined>(undefined)
      const kernel = yield* makeKernel([core, alt, arranger('compose', current)], { arrangers: ['compose'] })
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'yo')
      yield* Ref.set(current, table({ 'alt/impl': { by: 'c', overrides: [] }, 'core/impl': { by: 'c', strength: 'normal' } }))
      yield* kernel.refresh({ strict: true })
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'hi ada')
      const plan = yield* kernel.explain(greet)
      assert.strictEqual(plan.impl.winner, 'core/impl')
      assert.include(plan.impl.shadowed[0]?.lostBecause ?? '', 'strength')
    }),
  )
})
