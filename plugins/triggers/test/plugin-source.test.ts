import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { temporaryDatabase, withDatabaseFile } from '@notrecode/storage-test/database'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, Layer, PubSub, Ref, Schema, Stream } from 'effect'
import { triggersCheck, triggersCreate, triggersRunNow, triggersPlugin, triggersSource, triggersSources } from '../src/index.ts'
import { as } from './harness.ts'

/** A fresh SQLite file per test, from a temp directory the scope removes. */
const database = temporaryDatabase('notrecode.sqlite')

/**
 * `plugins.outcomes` and `plugins.history` in `@notrecode/plugin-host`'s shape, so the source is proven against the
 * events the host really publishes — including a history entry beside every outcome.
 */
const Changes = Schema.Struct({ added: Schema.Array(Schema.String), removed: Schema.Array(Schema.String), changed: Schema.Array(Schema.String) })
const Outcome = Schema.Union([
  Schema.TaggedStruct('Reloaded', {
    entry: Schema.Number,
    generation: Schema.Number,
    millis: Schema.Number,
    changes: Changes,
    imported: Schema.Array(Schema.String),
  }),
  Schema.TaggedStruct('Unchanged', { entry: Schema.optionalKey(Schema.Number) }),
  Schema.TaggedStruct('Kept', { entry: Schema.optionalKey(Schema.Number), generation: Schema.Number, reason: Schema.String }),
  Schema.TaggedStruct('Reverted', {
    from: Schema.optionalKey(Schema.Number),
    target: Schema.optionalKey(Schema.Number),
    entry: Schema.Number,
    generation: Schema.Number,
    reason: Schema.String,
    plugins: Schema.Array(Schema.String),
  }),
])
type Outcome = typeof Outcome.Type
const PluginEvent = Schema.Struct({ seq: Schema.Number, outcome: Outcome })
const HistoryEntry = Schema.Struct({
  id: Schema.Number,
  at: Schema.Number,
  manifest: Schema.String,
  files: Schema.Record(Schema.String, Schema.String),
  status: Schema.Literals(['active', 'good', 'rejected', 'reverted']),
})
type HistoryEntry = typeof HistoryEntry.Type

const pluginsOutcomes = defineOperation({
  id: 'plugins.outcomes',
  kind: 'subscription',
  description: 'Fixture: the plugin reload outcomes a test publishes; starts with the recent ones, like the host.',
  input: Schema.Struct({}),
  output: PluginEvent,
})

const pluginsHistory = defineOperation({
  id: 'plugins.history',
  kind: 'query',
  description: 'Fixture: the plugin versions the test host tried to serve, newest last.',
  input: Schema.Struct({}),
  output: Schema.Array(HistoryEntry),
})

interface Host {
  readonly outcomes: PubSub.PubSub<typeof PluginEvent.Type>
  readonly history: Ref.Ref<ReadonlyArray<HistoryEntry>>
  readonly published: Ref.Ref<number>
}

const makeHost = Effect.gen(function* () {
  return {
    outcomes: yield* PubSub.unbounded<typeof PluginEvent.Type>({ replay: 16 }),
    history: yield* Ref.make<ReadonlyArray<HistoryEntry>>([]),
    published: yield* Ref.make(0),
  } satisfies Host
})

const fixtureHost = (host: Host) =>
  definePlugin({
    id: 'fixture-plugin-host',
    version: '1.0.0',
    operations: [pluginsOutcomes, pluginsHistory],
    setup: Effect.succeed([
      contribute(pluginsOutcomes).impl({ name: 'fixture', run: () => Stream.fromPubSub(host.outcomes) }),
      contribute(pluginsHistory).impl({ name: 'fixture', run: () => Ref.get(host.history) }),
    ]),
  })

/**
 * One plugin reload as the host records it: the history entry first (stamped `at`), then the outcome. The history id
 * outlives the process; `seq` counts from 1 again in a new one, so resetting `published` is what a restart looks like.
 * While `published` is not reset, `seq` and the history id are the same number, so a test can name either.
 */
const publish = (host: Host, at: number, outcome: (entry: number) => Outcome) =>
  Effect.gen(function* () {
    const id = (yield* Ref.get(host.history)).length + 1
    yield* Ref.update(host.history, entries => [...entries, { id, at, manifest: `manifest-${id}`, files: {}, status: 'good' as const }])
    const seq = yield* Ref.updateAndGet(host.published, previous => previous + 1)
    yield* PubSub.publish(host.outcomes, { seq, outcome: outcome(id) })
  })

/** The event at `index`, so a short stream fails the assertion that asked for it instead of the index access. */
const at = <A>(events: ReadonlyArray<A>, index: number): A => {
  const event = events[index]
  if (event === undefined) throw new Error(`expected an event at ${index}, got ${events.length}`)
  return event
}

const plugins = (host: Host) => [triggersPlugin({ reconcileInterval: '1 day', restartDelay: '1 day' }), fixtureHost(host)]

/** One process lifetime on `filename`, with the fixture host's outcomes. A second call is a restart. */
const overStore = (filename: string, host: Host) =>
  Effect.flatMap(Layer.build(Layer.mergeAll(SqlitePlatform.node({ filename }), NodeServices.layer)), services =>
    makeKernel(plugins(host)).pipe(Effect.provideContext(services)),
  )

/** The dedup key of a source event: a watched plugin outcome always names one. */
const keyOf = (event: { readonly key: string | null }): string => {
  if (event.key === null) throw new Error('a plugin outcome fires with a key of its own')
  return event.key
}

const collect = (
  kernel: KernelShape,
  config: typeof Schema.Json.Type,
  options: { readonly cursor: typeof Schema.Json.Type; readonly createdAt: number },
  count: number,
) =>
  kernel.stream(triggersSource, { triggerId: 'probe', type: 'plugin', config, cursor: options.cursor, createdAt: options.createdAt }).pipe(
    Stream.take(count),
    Stream.runCollect,
    Effect.map(events => [...events]),
  )

const reverted =
  (reason: string, plugins: ReadonlyArray<string>) =>
  (entry: number): Outcome => ({ _tag: 'Reverted', entry, generation: entry + 1, reason, plugins })

describe('the plugin source', () => {
  it.effect('is listed by triggers.sources and validated by triggers.check', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel(plugins(yield* makeHost))
      const source = (yield* kernel.invoke(triggersSources, {})).find(entry => entry.type === 'plugin')
      assert.isDefined(source, 'triggers.sources lists the plugin source')
      assert.include(JSON.stringify(source?.config), 'Reverted', 'its JSON Schema names the outcomes it watches')

      assert.deepInclude(yield* kernel.invoke(triggersCheck, { type: 'plugin', config: { on: ['Reverted'] } }), {
        summary: 'plugin Reverted',
        once: false,
        operations: [],
      })
      assert.strictEqual(
        (yield* kernel.invoke(triggersCheck, { type: 'plugin', config: { on: ['Reverted', 'Kept'], plugin: '@notrecode/web' } })).summary,
        'plugin Reverted,Kept of @notrecode/web',
      )

      for (const config of [{ on: ['Exploded'] }, { on: [] }, { on: ['Kept'], plugin: '@notrecode/web' }]) {
        const refused = yield* Effect.result(kernel.invoke(triggersCheck, { type: 'plugin', config }))
        assert.strictEqual(refused._tag, 'Failure', `${JSON.stringify(config)} is refused`)
      }
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, database))),
  )

  it.effect('a Reverted outcome fires once and a Reloaded one does not, unless it is watched', () =>
    Effect.gen(function* () {
      const host = yield* makeHost
      const kernel = yield* makeKernel(plugins(host))
      yield* publish(host, 1_000_010, entry => ({
        _tag: 'Reloaded',
        entry,
        generation: 2,
        millis: 3,
        changes: { added: ['@notrecode/web'], removed: [], changed: [] },
        imported: [],
      }))
      yield* publish(host, 1_000_020, reverted('two defects during probation', ['@notrecode/web']))
      yield* publish(host, 1_000_030, reverted('a person asked for the previous version', ['@notrecode/web']))

      const events = yield* collect(kernel, { on: ['Reverted'] }, { cursor: null, createdAt: 1_000_000 }, 2)
      assert.deepStrictEqual(
        events.map(event => event.key),
        ['plugin:2:3:2', 'plugin:3:4:3'],
        'the Reloaded outcome is not watched',
      )
      const first = at(events, 0)
      assert.deepInclude(first, { subject: 'plugin:@notrecode/web', cursor: { seq: 2, entry: 2 } })
      assert.match(first.summary, /^plugin Reverted @notrecode\/web: two defects during probation$/)
      assert.deepInclude(first.data, { seq: 2 })
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, database))),
  )

  it.effect('history older than the trigger never fires it', () =>
    Effect.gen(function* () {
      const host = yield* makeHost
      const kernel = yield* makeKernel(plugins(host))
      yield* publish(host, 1_000_000 - 60_000, reverted('probation defects, long before the trigger existed', ['@notrecode/web']))
      yield* publish(host, 1_000_010, reverted('after the trigger was created', ['@notrecode/web']))

      const events = yield* collect(kernel, { on: ['Reverted'] }, { cursor: null, createdAt: 1_000_000 }, 1)
      assert.deepStrictEqual(
        events.map(event => event.key),
        ['plugin:2:3:2'],
        'the outcome from before the trigger is a baseline, not a fire',
      )
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, database))),
  )

  it.effect('a restart from the cursor does not refire an outcome it handled, and a new process still fires', () =>
    Effect.gen(function* () {
      const host = yield* makeHost
      const kernel = yield* makeKernel(plugins(host))
      const createdAt = 1_000_000
      yield* publish(host, createdAt - 60_000, reverted('before the trigger', ['@notrecode/web']))
      yield* publish(host, createdAt + 10, reverted('after the trigger', ['@notrecode/web']))
      const first = at(yield* collect(kernel, { on: ['Reverted'] }, { cursor: null, createdAt }, 1), 0)
      assert.deepStrictEqual(first.cursor, { seq: 2, entry: 2 })

      yield* publish(host, createdAt + 20, reverted('while the trigger watched', ['@notrecode/web']))
      const restarted = yield* collect(kernel, { on: ['Reverted'] }, { cursor: first.cursor ?? null, createdAt }, 1)
      assert.deepStrictEqual(
        restarted.map(event => event.key),
        ['plugin:3:4:3'],
        'the replayed outcomes are already handled',
      )

      // `plugins.outcomes` numbers its events per process: the cursor of a process that published more than this one
      // must not swallow an outcome a newer history entry proves is new.
      yield* publish(host, createdAt + 30, reverted('in a fresh process', ['@notrecode/web']))
      const fresh = yield* collect(kernel, { on: ['Reverted'] }, { cursor: { seq: 9, entry: 3 }, createdAt }, 1)
      assert.deepStrictEqual(
        fresh.map(event => event.key),
        ['plugin:4:5:4'],
      )
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, database))),
  )

  it.effect('plugin: only outcomes that name it count', () =>
    Effect.gen(function* () {
      const host = yield* makeHost
      const kernel = yield* makeKernel(plugins(host))
      yield* publish(host, 1_000_010, reverted('another plugin', ['@notrecode/other']))
      yield* publish(host, 1_000_020, entry => ({
        _tag: 'Reloaded',
        entry,
        generation: 2,
        millis: 3,
        changes: { added: [], removed: [], changed: ['@notrecode/web'] },
        imported: [],
      }))
      yield* publish(host, 1_000_030, reverted('this one', ['@notrecode/web']))

      const events = yield* collect(kernel, { on: ['Reloaded', 'Reverted'], plugin: '@notrecode/web' }, { cursor: null, createdAt: 1_000_000 }, 2)
      assert.deepStrictEqual(
        events.map(event => event.key),
        ['plugin:2:2:2', 'plugin:3:4:3'],
      )
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, database))),
  )

  it.effect('a restarted process that numbers its outcomes from 1 again still fires the newer one', () =>
    withDatabaseFile('plugin-restart.db', filename =>
      Effect.gen(function* () {
        const host = yield* makeHost
        const createdAt = 1_000_000
        const first = yield* overStore(filename, host)
        const trigger = yield* as(
          first.invoke(triggersCreate, {
            name: 'a plugin went back to a previous version',
            source: { type: 'plugin', config: { on: ['Reverted'] } },
            action: { _tag: 'Invoke', operation: 'plugins.history', input: {} },
          }),
        )

        yield* publish(host, createdAt + 10, reverted('the process that saw it first', ['@notrecode/web']))
        const handled = at(yield* collect(first, { on: ['Reverted'] }, { cursor: null, createdAt }, 1), 0)
        const fired = yield* as(first.invoke(triggersRunNow, { id: trigger.id, key: keyOf(handled) }))
        assert.strictEqual(fired.outcome, 'fired', 'the first process fires the outcome it saw')

        // A restart: the outcome numbering starts over while the history entry keeps climbing, so the same sequence
        // number now names another outcome — deduping on it alone would swallow every outcome after a restart.
        yield* Ref.set(host.published, 0)
        const next = yield* overStore(filename, host)
        yield* publish(host, createdAt + 20, reverted('the process after the restart', ['@notrecode/web']))
        const event = at(yield* collect(next, { on: ['Reverted'] }, { cursor: handled.cursor ?? null, createdAt }, 1), 0)
        assert.notStrictEqual(keyOf(event), keyOf(handled))
        const again = yield* as(next.invoke(triggersRunNow, { id: trigger.id, key: keyOf(event) }))
        assert.strictEqual(again.outcome, 'fired', 'a new process fires its outcome instead of deduping it against the old one')
      }),
    ),
  )
})
