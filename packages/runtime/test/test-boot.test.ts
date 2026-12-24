import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, FileSystem, Layer, Path, type Schema } from 'effect'
import { bootScope } from '../src/boot-scope.ts'
import { type BuiltinSwitches, isBuiltinAsked } from '../src/builtin-enabled.ts'
import { local, runtimeInfo } from '../src/index.ts'
import { TestBoot } from '../src/test-boot.ts'
import { environment, platform, scratch } from './harness.ts'

/** A repository whose `goals` package recorded `rows`, with the nested manifest most of ours keep beside their tests. */
const recorded = (
  rows: Readonly<Record<string, ReadonlyArray<string>>> | undefined,
  wholeSet: Readonly<Record<string, string>> = {},
  later: Parameters<typeof TestBoot.make>[0]['later'] = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const dirs = yield* scratch
    const root = path.join(path.dirname(dirs.home), 'repository')
    const tests = path.join(root, 'plugins/goals/test')
    yield* fs.makeDirectory(tests, { recursive: true })
    yield* fs.writeFileString(path.join(root, 'plugins/goals/package.json'), '{}')
    yield* fs.writeFileString(path.join(tests, 'package.json'), '{}')
    if (rows !== undefined) yield* fs.writeFileString(path.join(root, 'plugins/goals', TestBoot.recordFile), JSON.stringify(rows))
    const boots = TestBoot.make({ root, wholeSet, later, testFile: () => path.join(tests, 'goals.test.ts') })
    // The setup file of this very run holds the seam: it gets it back when the case ends.
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const before = bootScope.choose
        bootScope.choose = request => boots.choose(request).pipe(Effect.provide(platform), Effect.orDie)
        return before
      }),
      before => Effect.sync(() => (bootScope.choose = before)),
    )

    return {
      boots,
      boot: <A, E>(use: Effect.Effect<A, E, Kernel>) =>
        use.pipe(Effect.provide(local({ project: null, pluginLoad: 'off' }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home }))))),
    }
  })

const loaded = Effect.flatMap(Kernel, kernel => Effect.map(kernel.invoke(runtimeInfo, {}), info => info.plugins.builtin))

const call = (operationId: string) => Effect.flatMap(Kernel, kernel => Effect.exit(kernel.invokeEncoded(operationId, {})))

describe('the boot of a recorded test file', () => {
  it.live('composes its own plugin and who takes part in what it reaches, though its test folder has a manifest of its own', () =>
    Effect.gen(function* () {
      const { boot, boots } = yield* recorded({ 'test/goals.test.ts': ['goals.get', 'health.list'] })
      const plugins = yield* boot(loaded)
      assert.includeMembers([...plugins], ['goals', 'triggers', 'runs', 'threads'])
      assert.notInclude(plugins, 'plans')
      assert.deepStrictEqual(boots.takeMisses(), [])
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('misses the plugin a call reaches and the record does not', () =>
    Effect.gen(function* () {
      const { boot, boots } = yield* recorded({ 'test/goals.test.ts': ['goals.get'] })
      yield* boot(call('plans.list'))
      const misses = boots.takeMisses().filter(miss => miss.operation === 'plans.list')
      assert.deepStrictEqual(
        misses.map(miss => miss.entries),
        [['plans']],
      )
      const told = TestBoot.describe(misses, 'plugins/goals')
      assert.include(told, 'plans.list: plans')
      assert.include(told, 'node --run test:boot -- plugins/goals')
      assert.deepStrictEqual(boots.takeMisses(), [], 'told once')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('composes who takes part in what a recorded operation calls only once it lasts long enough', () =>
    Effect.gen(function* () {
      const later = { 'goals.get': { reaches: ['plans.list'], why: 'the timing decides' } }
      const { boot, boots } = yield* recorded({ 'test/goals.test.ts': ['goals.get'] }, {}, later)
      yield* boot(call('plans.list'))
      assert.deepStrictEqual(
        boots.takeMisses().filter(miss => miss.operation === 'plans.list'),
        [],
      )
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('starts a file nobody recorded from what the other files of its package reach', () =>
    Effect.gen(function* () {
      const { boot } = yield* recorded({ 'test/other.test.ts': ['plans.list'] })
      assert.includeMembers([...(yield* boot(loaded))], ['goals', 'plans'])
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('composes everything for a file on the written list, and refuses the package nobody recorded', () =>
    Effect.gen(function* () {
      const listed = yield* Effect.scoped(
        Effect.gen(function* () {
          const { boot, boots } = yield* recorded({ 'test/goals.test.ts': ['goals.get'] }, { 'plugins/goals/test/goals.test.ts': 'counts every plugin' })
          const plugins = yield* boot(loaded)
          assert.deepStrictEqual(boots.takeMisses(), [])

          return plugins
        }),
      )
      assert.includeMembers([...listed], ['goals', 'plans', 'activity', 'themes'])
      const { boot, boots } = yield* recorded(undefined)
      assert.deepStrictEqual([...(yield* boot(loaded))].toSorted(), [...listed].toSorted())
      const told = TestBoot.describe(boots.takeMisses(), 'plugins/goals')
      assert.include(told, 'node --run test:boot -- plugins/goals')
      assert.include(told, 'tooling/test-boot/whole-set.json')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})

describe('who a boot keeps', () => {
  const index = {
    entries: ['subject', 'owner', 'guard', 'needed', 'stranger', 'off'],
    owners: { 'owner.call': 'owner', 'stranger.call': 'stranger' },
    contributors: { 'owner.call': ['guard', 'off'] },
    needs: { guard: ['needed'] },
  }
  const entry = (id: string, distributed = true) => ({ id, distributed, requires: id === 'needed' ? ['stranger'] : [] })
  const keep = (operations: ReadonlyArray<string>, enabled: ReadonlyArray<string>, asked: ReadonlyArray<string> = [], also: ReadonlyArray<string> = []) =>
    [
      ...TestBoot.scopeOf({
        index,
        request: {
          entries: [...index.entries.map(id => entry(id)), entry('unindexed'), entry('own', false)],
          enabled: new Set(enabled),
          asked: new Set(asked),
        },
        subject: 'subject',
        operations,
        also,
      }),
    ].toSorted()

  it('keeps the guard of a reached operation, what the guard needs, what the test brought and what the index does not know', () => {
    const on = ['subject', 'owner', 'guard', 'needed', 'stranger', 'unindexed', 'own']
    assert.deepStrictEqual(keep([], on), ['own', 'subject', 'unindexed'])
    assert.deepStrictEqual(keep(['owner.call'], on), ['guard', 'needed', 'own', 'owner', 'stranger', 'subject', 'unindexed'])
    assert.deepStrictEqual(keep([], [...on, 'off'], ['off']), ['off', 'own', 'subject', 'unindexed'], 'the configuration of the test switches it on')
    assert.deepStrictEqual(
      keep([], on, [], ['needed']),
      ['needed', 'own', 'stranger', 'subject', 'unindexed'],
      'the written list names it, and it brings what it requires',
    )
    assert.notInclude(keep(['owner.call'], on, [], ['off']), 'off', 'an entry the configuration turns off stays off')
  })

  it('counts a plugin as asked for when its switch or its own settings turn it on, never when only its default does', () => {
    const hooks = { id: 'hooks', enabledWhen: (config: Schema.Json) => typeof config === 'object' && config !== null && 'sources' in config }
    const asked = (settings?: BuiltinSwitches['builtin'][string]) =>
      isBuiltinAsked(hooks, { plugins: { builtin: settings === undefined ? {} : { hooks: settings } } })
    assert.isFalse(asked())
    assert.isTrue(asked({ enabled: true }))
    assert.isTrue(asked({ config: { sources: ['claude'] } }), 'settings it loads for')
    assert.isFalse(asked({ config: { other: 1 } }), 'settings it does not load for')
    assert.isFalse(asked({ enabled: false, config: { sources: ['claude'] } }), 'the written switch wins')
  })
})
