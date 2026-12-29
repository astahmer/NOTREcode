import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import type { ConfigStoreShape, ConfigTarget, JsonObject } from '@notrecode/runtime-contracts/services'
import { Effect, Option, Schema } from 'effect'
import { ConfigLayers, ConfigStores, loadConfig, loadInstallation } from '../src/index.ts'

const JsonRecord = Schema.Record(Schema.String, Schema.Json)

const installation = { scope: 'installation' } as const
const profile = (name: string) => ({ scope: 'profile', name, project: null }) as const
const project = '/work/billing'

/** `plugins.builtin.web.config` as a saved installation or profile file holds it: `busyEnter` stays, the old key is what varies. */
const webConfig = (draftNames: string | undefined): JsonObject => ({
  plugins: { builtin: { web: { config: { busyEnter: 'steer', ...(draftNames === undefined ? {} : { draftNames }) } } } },
})

/** A store that records every write, so a test can say what a start wrote. */
const recording = (store: ConfigStoreShape, writes: Array<ConfigTarget>): ConfigStoreShape => ({
  ...store,
  write: (target, document) =>
    Effect.andThen(
      Effect.sync(() => writes.push(target)),
      store.write(target, document),
    ),
})

/** A store whose writes fail, as on a read-only file. Reads still answer. */
const readOnly = (store: ConfigStoreShape): ConfigStoreShape => ({
  ...store,
  write: () => Effect.die(new Error('EACCES: permission denied (read-only file)')),
})

/** A JSON object decoded from an unknown value, or undefined when it is not one. */
const recordOf = (value: Schema.Json | undefined): JsonObject | undefined => Option.getOrUndefined(Schema.decodeUnknownOption(JsonRecord)(value))

/** `plugins.builtin.web` of a document, decoded step by step: a value of another shape gives undefined. */
const webOf = (document: JsonObject | undefined): JsonObject | undefined => {
  const plugins = recordOf(document?.['plugins'])
  const builtin = recordOf(plugins?.['builtin'])
  return recordOf(builtin?.['web'])
}

for (const value of ['off', 'press', 'auto']) {
  describe(`a saved web.draftNames: ${value}`, () => {
    it.effect('in config.json: the start works, the key is removed, busyEnter stays, a second start writes nothing', () =>
      Effect.gen(function* () {
        const base = yield* ConfigStores.memory([[installation, webConfig(value)]])
        const writes: Array<ConfigTarget> = []
        const store = recording(base, writes)
        const first = yield* loadInstallation({ home: '/nowhere', store })
        assert.deepStrictEqual(webOf(first.raw), { config: { busyEnter: 'steer' } })
        assert.deepStrictEqual(writes, [installation])
        assert.deepStrictEqual(Option.getOrUndefined(yield* base.read(installation)), webConfig(undefined))
        const second = yield* loadInstallation({ home: '/nowhere', store })
        assert.deepStrictEqual(second.raw, webConfig(undefined))
        assert.deepStrictEqual(writes, [installation])
      }).pipe(Effect.provide(NodeServices.layer)),
    )

    it.effect('in a home profile the start uses: the key is removed from the file, busyEnter stays', () =>
      Effect.gen(function* () {
        const base = yield* ConfigStores.memory([
          [installation, {}],
          [profile('work'), { format: 'notrecode.profile', version: 1, name: 'work', config: webConfig(value) }],
        ])
        const writes: Array<ConfigTarget> = []
        const loaded = yield* loadConfig({ project: null, profile: 'work', store: recording(base, writes) })
        assert.isDefined(loaded)
        assert.deepStrictEqual(Option.getOrUndefined(yield* base.read(profile('work'))), {
          format: 'notrecode.profile',
          version: 1,
          name: 'work',
          config: webConfig(undefined),
        })
        assert.deepStrictEqual(writes, [profile('work')])
        yield* loadConfig({ project: null, profile: 'work', store: recording(base, writes) })
        assert.deepStrictEqual(writes, [profile('work')])
      }).pipe(Effect.provide(NodeServices.layer)),
    )
  })
}

describe('a saved web.draftNames in a profile this one extends', () => {
  it.effect('is removed from the parent file too, and the child keeps its own values', () =>
    Effect.gen(function* () {
      const base = yield* ConfigStores.memory([
        [installation, {}],
        [profile('work'), { format: 'notrecode.profile', version: 1, name: 'work', extends: 'base', config: { plugins: {} } }],
        [profile('base'), { format: 'notrecode.profile', version: 1, name: 'base', config: webConfig('press') }],
      ])
      const writes: Array<ConfigTarget> = []
      yield* loadConfig({ project: null, profile: 'work', store: recording(base, writes) })
      assert.deepStrictEqual(Option.getOrUndefined(yield* base.read(profile('base'))), {
        format: 'notrecode.profile',
        version: 1,
        name: 'base',
        config: webConfig(undefined),
      })
      assert.deepStrictEqual(writes, [profile('base')])
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})

describe('a saved web.draftNames in a project file', () => {
  it.effect('is cleaned in memory only: the project file is not written', () =>
    Effect.gen(function* () {
      const base = yield* ConfigStores.memory([
        [installation, {}],
        [{ scope: 'project', project }, webConfig('auto')],
      ])
      const writes: Array<ConfigTarget> = []
      const layers = yield* ConfigLayers.load({ project, store: recording(base, writes) })
      // The document the start uses: the key is gone, busyEnter stays.
      assert.deepStrictEqual(webOf(layers.project?.raw), { config: { busyEnter: 'steer' } })
      assert.deepStrictEqual(writes, [])
      assert.deepStrictEqual(Option.getOrUndefined(yield* base.read({ scope: 'project', project })), webConfig('auto'))
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})

describe('a read-only file', () => {
  it.effect('still starts, with the key dropped in memory', () =>
    Effect.gen(function* () {
      const base = yield* ConfigStores.memory([[installation, webConfig('press')]])
      const loaded = yield* loadInstallation({ home: '/nowhere', store: readOnly(base) })
      assert.deepStrictEqual(webOf(loaded.raw), { config: { busyEnter: 'steer' } })
      assert.deepStrictEqual(Option.getOrUndefined(yield* base.read(installation)), webConfig('press'))
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})

describe('another unknown key next to the retired one', () => {
  // The refusal of an unknown web key is the web plugin's config decode, after this start; here the key must survive the
  // removal untouched, so that decode still sees it.
  it.effect('stays in the document: only draftNames is taken out', () =>
    Effect.gen(function* () {
      const withOther = { plugins: { builtin: { web: { config: { busyEnter: 'steer', draftNames: 'press', somethingElse: true } } } } }
      const store = yield* ConfigStores.memory([[installation, withOther]])
      const loaded = yield* loadInstallation({ home: '/nowhere', store })
      assert.deepStrictEqual(webOf(loaded.raw), { config: { busyEnter: 'steer', somethingElse: true } })
      assert.deepStrictEqual(Option.getOrUndefined(yield* store.read(installation)), {
        plugins: { builtin: { web: { config: { busyEnter: 'steer', somethingElse: true } } } },
      })
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
