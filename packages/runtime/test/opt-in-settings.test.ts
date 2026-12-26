import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Option, Schema } from 'effect'
import { distributionBuiltins } from '../src/builtins.ts'

/** The distribution's built-in entries, the runtime's and those its plugin packages carry. */
const builtinPlugins = await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))

/**
 * A setting a plugin reads is settable only once its built-in entry declares it: a profile boot and `notre config set` both
 * decode `plugins.builtin.<id>.config` with `onExcessProperty: 'error'` (`src/builtin.ts`), so a key the plugin honours
 * but the entry's Schema omits is refused as an excess property and the documented command cannot work. The advisor's
 * README promised `notre config set plugins.builtin.advisor.config.autoConsult repeated-failure`, and a delegation error
 * hint said `disable delegation.handbackAdvice`: neither key existed.
 */

/** The config Schema a built-in entry ships as data (`BuiltinPlugin.configSchema`). */
const configSchemaOf = (id: string) => {
  const entry = builtinPlugins.find(candidate => candidate.id === id)
  assert.isDefined(entry, `the runtime ships the ${id} entry`)
  assert.isDefined(entry?.configSchema, `${id} ships its config Schema, which the settings registry reads`)
  return entry?.configSchema ?? Schema.Struct({})
}

/** What a profile boot and `notre config set` do: an unknown key is an error, never silently dropped. */
const decode = (id: string, config: unknown) => Schema.decodeUnknownEffect(configSchemaOf(id))(config, { onExcessProperty: 'error', errors: 'all' })

/** The decoded config, read through a local Shape so the fields the plugins honour can be asserted one by one. */
const read = <A>(schema: Schema.Codec<A>, value: unknown) => Schema.decodeUnknownSync(schema)(value)

const AdvisorSettings = Schema.Struct({
  model: Schema.optionalKey(Schema.String),
  autoConsult: Schema.optionalKey(Schema.String),
  consultTimeoutMillis: Schema.optionalKey(Schema.Int),
})

const DelegationSettings = Schema.Struct({
  handbackAdvice: Schema.optionalKey(Schema.String),
  injectSettled: Schema.optionalKey(Schema.Boolean),
})

/** The description one config field carries into the settings catalog (`Schema.toJsonSchemaDocument`). */
const Field = Schema.Struct({ description: Schema.optionalKey(Schema.String) })
const Properties = Schema.Struct({ properties: Schema.Record(Schema.String, Field) })

const descriptionOf = (id: string, field: string) =>
  read(Properties, Schema.toJsonSchemaDocument(configSchemaOf(id)).schema).properties[field]?.description ?? ''

describe('opt-in settings the advisor and delegation plugins honour', () => {
  it.effect('the advisor built-in accepts autoConsult and consultTimeoutMillis, not an excess property', () =>
    Effect.gen(function* () {
      const decoded = yield* decode('advisor', { model: 'scripted/default', autoConsult: 'repeated-failure', consultTimeoutMillis: 5_000 })
      const settings = read(AdvisorSettings, decoded)
      assert.strictEqual(settings.autoConsult, 'repeated-failure', 'the mode the README tells the installation to set survives decoding')
      assert.strictEqual(settings.consultTimeoutMillis, 5_000, 'the timeout the plugin bounds a consult with survives decoding')
    }),
  )

  it.effect('delegation accepts handbackAdvice and injectSettled, not an excess property', () =>
    Effect.gen(function* () {
      const decoded = yield* decode('delegation', { handbackAdvice: 'decide', injectSettled: true })
      const settings = read(DelegationSettings, decoded)
      assert.strictEqual(settings.handbackAdvice, 'decide', 'the mode the hand-back hint tells the coordinator to disable is settable')
      assert.strictEqual(settings.injectSettled, true, 'the settled-child entry the plugin reads is settable')
    }),
  )

  it.effect('absent keys decode to off: neither built-in opts itself in', () =>
    Effect.gen(function* () {
      const advisor = read(AdvisorSettings, yield* decode('advisor', { model: 'scripted/default' }))
      assert.isUndefined(advisor.autoConsult, 'no mode named: the plugin keeps its own default, off')
      assert.isUndefined(advisor.consultTimeoutMillis, 'no timeout named: the plugin keeps its own default')
      const delegation = read(DelegationSettings, yield* decode('delegation', {}))
      assert.isUndefined(delegation.handbackAdvice, 'no mode named: the plugin keeps its own default, stopped')
      assert.isUndefined(delegation.injectSettled, 'no flag named: no settled-child entry is injected, off')
    }),
  )

  it.effect('an unknown mode is refused, so each setting stays a named list and not free text', () =>
    Effect.gen(function* () {
      const advisor = yield* Effect.option(decode('advisor', { autoConsult: 'always' }))
      assert.isTrue(Option.isNone(advisor), 'autoConsult is a literal list')
      const delegation = yield* Effect.option(decode('delegation', { handbackAdvice: 'always' }))
      assert.isTrue(Option.isNone(delegation), 'handbackAdvice is a literal list')
    }),
  )

  it('describes every new field’s default and what it spends, where the settings catalog shows it', () => {
    for (const [id, field] of [
      ['advisor', 'autoConsult'],
      ['advisor', 'consultTimeoutMillis'],
      ['delegation', 'injectSettled'],
    ] as const) {
      const description = descriptionOf(id, field)
      assert.include(description, 'Off by default', `${id}.${field} says it is off by default`)
      assert.include(description, 'tokens', `${id}.${field} says what it spends`)
    }
    const handback = descriptionOf('delegation', 'handbackAdvice')
    assert.include(handback, 'On by default', 'delegation.handbackAdvice says it is on by default')
    assert.include(handback, 'tokens', 'delegation.handbackAdvice says what it spends')
  })
})
