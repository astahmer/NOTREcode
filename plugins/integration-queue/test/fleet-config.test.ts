import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path, Result, Schema } from 'effect'
import { IntegrationQueueOptions } from '../src/contracts.ts'
import { QueueConfigRules } from '../src/landing-config.ts'

/**
 * The fleet queue's plugin settings (`integration-queue.fleet`): typed hosts, lanes and gate budgets are read first,
 * and `landq.conf` plus `LANDQ_*` stay the fallback when a setting is unset, so an installation that sets nothing keeps
 * the file-only behavior. An invalid setting is refused with the field that is wrong.
 */

const withScratch = <A, E>(body: (context: { readonly fs: FileSystem.FileSystem; readonly path: Path.Path; readonly root: string }) => Effect.Effect<A, E>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-config-' })

      return yield* body({ fs, path, root })
    }),
  ).pipe(Effect.provide(NodeServices.layer))

const envOf =
  (values: Readonly<Record<string, string>> = {}) =>
  (name: string) =>
    Option.fromNullishOr(values[name])

const confOf = (path: Path.Path, root: string) =>
  [
    `fleet=${path.join(root, 'fleet')}`,
    `state=${path.join(root, 'state')}`,
    `repo=${path.join(root, 'repo')}`,
    'lanes=2',
    'host conf-host,ssh=conf-alias,config=/conf/lander.conf,cmd=bash /conf/land-git.sh',
  ].join('\n')

const writeConf = (context: { readonly fs: FileSystem.FileSystem; readonly path: Path.Path; readonly root: string }, text: string) =>
  Effect.gen(function* () {
    const conf = context.path.join(context.root, 'landq.conf')
    yield* context.fs.writeFileString(conf, `${text}\n`)

    return { conf, text: yield* context.fs.readFileString(conf) }
  })

describe('fleet queue plugin settings', () => {
  it.effect('lets the typed fleet setting win over landq.conf and LANDQ_*', () =>
    withScratch(context =>
      Effect.gen(function* () {
        const { conf, text } = yield* writeConf(context, confOf(context.path, context.root))
        const settings = {
          hosts: [{ name: 'setting-host', ssh: 'setting-alias', config: '/s/lander.conf', command: 'bash /s/land-git.sh' }],
          lanes: 3,
          budgets: { maxSelected: 120, grace: 30, batchSeconds: 480, probeTtl: 45 },
        }
        const decoded = QueueConfigRules.decode(conf, text, envOf({ LANDQ_MAX_SELECTED: '999', LANDQ_LANES: '5' }), settings)
        if (QueueConfigRules.problem(decoded)) return assert.fail(decoded.message)

        assert.deepStrictEqual(decoded.landers, ['setting-host'])
        assert.deepStrictEqual([...decoded.hosts.keys()], ['setting-host'])
        assert.deepStrictEqual(decoded.hosts.get('setting-host'), {
          name: 'setting-host',
          ssh: 'setting-alias',
          config: '/s/lander.conf',
          command: 'bash /s/land-git.sh',
        })
        assert.deepStrictEqual(
          [decoded.limits.lanes, decoded.limits.maxSelected, decoded.limits.grace, decoded.limits.batchSeconds, decoded.limits.probeTtl],
          [3, 120, 30, 480, 45],
        )
      }),
    ),
  )

  it.effect('fills a setting host’s missing ssh, config and command from its name and the lander environment', () =>
    withScratch(context =>
      Effect.gen(function* () {
        const { conf, text } = yield* writeConf(context, confOf(context.path, context.root))
        const decoded = QueueConfigRules.decode(conf, text, envOf({ LANDQ_LANDER_CONFIG: '/env/lander.conf', LANDQ_LAND_CMD: 'bash /env/land-git.sh' }), {
          hosts: [{ name: 'setting-host' }],
        })
        if (QueueConfigRules.problem(decoded)) return assert.fail(decoded.message)

        assert.deepStrictEqual(decoded.hosts.get('setting-host'), {
          name: 'setting-host',
          ssh: 'setting-host',
          config: '/env/lander.conf',
          command: 'bash /env/land-git.sh',
        })
      }),
    ),
  )

  it.effect('falls back to landq.conf and LANDQ_* when the setting is unset, field by field', () =>
    withScratch(context =>
      Effect.gen(function* () {
        const { conf, text } = yield* writeConf(context, confOf(context.path, context.root))
        const env = envOf({ LANDQ_LANE_TRY: '0', LANDQ_MAX_SELECTED: '480' })
        const fromConf = QueueConfigRules.decode(conf, text, env)
        if (QueueConfigRules.problem(fromConf)) return assert.fail(fromConf.message)

        assert.deepStrictEqual(fromConf.landers, ['conf-host'])
        assert.deepStrictEqual(fromConf.hosts.get('conf-host'), {
          name: 'conf-host',
          ssh: 'conf-alias',
          config: '/conf/lander.conf',
          command: 'bash /conf/land-git.sh',
        })
        assert.deepStrictEqual([fromConf.limits.lanes, fromConf.limits.maxSelected, fromConf.limits.laneTry], [2, 480, 0])

        const partial = QueueConfigRules.decode(conf, text, env, { lanes: 4 })
        if (QueueConfigRules.problem(partial)) return assert.fail(partial.message)

        assert.deepStrictEqual(partial.limits.lanes, 4)
        assert.deepStrictEqual(partial.limits.lanes, 4)
        assert.deepStrictEqual(partial.limits.maxSelected, 480)
        assert.deepStrictEqual(partial.landers, ['conf-host'])
        const defaults = QueueConfigRules.decode(conf, text, envOf())
        if (QueueConfigRules.problem(defaults)) return assert.fail(defaults.message)
        assert.deepStrictEqual(defaults.limits.maxSelected, 600)
      }),
    ),
  )

  it.effect('reads the setting’s paths first when a setup form asks where the queue files are', () =>
    withScratch(context =>
      Effect.sync(() => {
        const { path, root } = context
        const text = confOf(path, root)
        const fleet = path.join(root, 'setting-fleet')
        const state = path.join(root, 'setting-state')
        const queue = path.join(root, 'setting-queue.txt')
        const files = QueueConfigRules.files(text, envOf(), { fleet, state, queue })
        assert.deepStrictEqual(files, {
          fleet: Option.some(fleet),
          directory: Option.some(path.join(fleet, 'landq')),
          state: Option.some(state),
          queue: Option.some(queue),
        })
      }),
    ),
  )

  it('ignores an unknown or alias setting key such as `limits`', () => {
    const options = Schema.decodeUnknownResult(IntegrationQueueOptions)({
      fleet: { queue: '/q/land-queue.txt', ledger: '/q/ledger.tsv', limits: { maxSelected: 120 }, budgets: { maxSelected: 240 } },
    })
    assert.isTrue(Result.isSuccess(options))
    if (Result.isFailure(options)) return assert.fail(options.failure.message)
    assert.notProperty(options.success.fleet, 'limits')
    assert.strictEqual(options.success.fleet?.budgets?.maxSelected, 240)
  })

  it.effect('refuses an invalid setting with the offending field named', () =>
    withScratch(context =>
      Effect.gen(function* () {
        const { conf, text } = yield* writeConf(context, confOf(context.path, context.root))
        const env = envOf()
        const badHost = QueueConfigRules.decode(conf, text, env, { hosts: [{ name: 'bad name' }] })
        assert.isTrue(QueueConfigRules.problem(badHost))
        if (QueueConfigRules.problem(badHost)) {
          assert.include(badHost.message, 'invalid integration-queue.fleet setting')
          assert.include(badHost.message, 'hosts')
        }
        const relativeConfig = QueueConfigRules.decode(conf, text, env, { hosts: [{ name: 'host-a', config: 'lander.conf' }] })
        assert.isTrue(QueueConfigRules.problem(relativeConfig))
        if (QueueConfigRules.problem(relativeConfig)) assert.include(relativeConfig.message, 'config')
        const badLanes = QueueConfigRules.decode(conf, text, env, { lanes: 0 })
        assert.isTrue(QueueConfigRules.problem(badLanes))
        if (QueueConfigRules.problem(badLanes)) assert.include(badLanes.message, 'lanes')
        const badBudget = QueueConfigRules.decode(conf, text, env, { budgets: { maxSelected: 0 } })
        assert.isTrue(QueueConfigRules.problem(badBudget))
        if (QueueConfigRules.problem(badBudget)) assert.include(badBudget.message, 'maxSelected')

        const options = Schema.decodeUnknownResult(IntegrationQueueOptions)({
          fleet: { queue: '/q/land-queue.txt', ledger: '/q/ledger.tsv', lanes: 0 },
        })
        assert.isTrue(Result.isFailure(options))
        if (Result.isFailure(options)) assert.isAbove(options.failure.message.length, 0)
      }),
    ),
  )
})
