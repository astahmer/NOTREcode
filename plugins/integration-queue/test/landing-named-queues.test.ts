import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { runsPlugin } from '@notrecode/runs'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { ConfigProvider, Effect, Exit, FileSystem, Layer, Path, Schema } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import {
  IntegrationQueueOptions,
  landingDrop,
  landingEnqueue,
  landingFleetSetup,
  landingHistory,
  landingQueue,
  landingReorder,
  landingRequeue,
} from '../src/contracts.ts'
import { integrationQueuePlugin } from '../src/index.ts'
import { NamedQueues, queueConfigOf } from '../src/landing.ts'

/**
 * The landing queues of other repositories (`integration-queue.queues`): each input that names one reads and writes that
 * queue's own ledger and never the fleet's, and its `landq.conf` is the one kept beside that ledger. The planted fault of
 * each case is the queue name being dropped on the way: the fleet's files answer, or change.
 */

const alice = human('alice', { correlationId: 'test' })

const exposureBase = definePlugin({
  id: 'exposure-base',
  version: '1.0.0',
  operations: [toolsExposed],
  setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

const row = (seq: number, bookmark: string, state: string, detail: string) =>
  `${String(seq)}\t2026-12-22 10:00:0${String(seq)}\t${bookmark}\t${state}\t${detail}\n`

const files = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-named-queues-' })
  const fleet = { queue: path.join(root, 'fleet', 'land-queue.txt'), ledger: path.join(root, 'fleet', 'landq', 'ledger.tsv') }
  const app = { ledger: path.join(root, 'app', 'landq', 'ledger.tsv'), repo: path.join(root, 'app', 'checkout') }
  yield* fs.makeDirectory(path.dirname(fleet.ledger), { recursive: true })
  yield* fs.makeDirectory(path.dirname(app.ledger), { recursive: true })
  yield* fs.writeFileString(fleet.queue, '')
  yield* fs.writeFileString(fleet.ledger, row(1, 'l-shared-name', 'queued', 'by=lead'))
  yield* fs.writeFileString(app.ledger, [row(1, 'l-shared-name', 'queued', 'by=ada'), row(2, 'l-second', 'queued', 'by=ada')].join(''))

  return { fs, path, root, fleet, app }
})

const confText = (input: { readonly fleet: string; readonly host: string; readonly repo: string }) =>
  [
    `fleet=${input.fleet}`,
    `repo=${input.repo}`,
    'base=develop',
    `host ${input.host},ssh=${input.host},config=/c/lander.conf,cmd=bash /c/land-project.sh`,
    '',
  ].join('\n')

const world = Effect.gen(function* () {
  const at = yield* files
  const database = yield* Layer.build(SqlitePlatform.node({ filename: at.path.join(at.root, 'integrations.db') }))
  const kernel = yield* makeKernel([exposureBase, runsPlugin(), integrationQueuePlugin({ paused: true, fleet: at.fleet, queues: { 'my-app': at.app } })]).pipe(
    Effect.provideContext(database),
  )

  return { ...at, kernel }
})

const run = <A, E>(body: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner>) =>
  body.pipe(Effect.provide(NodeServices.layer))

describe('landing.* on another repository’s queue', () => {
  it.live(
    'reads, moves, drops and requeues in the named ledger, needs no land-queue.txt there, and leaves the fleet’s files as they were',
    () =>
      run(
        Effect.scoped(
          Effect.gen(function* () {
            const { fs, path, kernel, fleet, app } = yield* world
            const before = yield* fs.readFileString(fleet.ledger)
            const names = (entries: ReadonlyArray<{ readonly bookmark: string }>) => entries.map(entry => entry.bookmark)
            const queue = 'my-app'

            const read = yield* kernel.invoke(landingQueue, { queue }).pipe(withInvocation(alice))
            assert.deepStrictEqual(names(read.entries), ['l-shared-name', 'l-second'])
            assert.deepStrictEqual(names((yield* kernel.invoke(landingQueue, {}).pipe(withInvocation(alice))).entries), ['l-shared-name'])

            const moved = yield* kernel.invoke(landingReorder, { queue, bookmark: 'l-second' }).pipe(withInvocation(alice))
            assert.deepStrictEqual(names(moved), ['l-second', 'l-shared-name'])

            const left = yield* kernel.invoke(landingDrop, { queue, bookmark: 'l-shared-name' }).pipe(withInvocation(alice))
            assert.deepStrictEqual(names(left), ['l-second'])
            assert.include(yield* fs.readFileString(app.ledger), 'l-shared-name\tcancelled')

            const again = yield* kernel.invoke(landingRequeue, { queue, bookmark: 'l-shared-name' }).pipe(withInvocation(alice))
            assert.sameMembers(names(again), ['l-second', 'l-shared-name'])

            assert.strictEqual(yield* fs.readFileString(fleet.ledger), before)
            assert.isFalse(yield* fs.exists(path.join(path.dirname(app.ledger), 'land-queue.txt')))
          }),
        ),
      ),
    20_000,
  )

  it.live(
    'history answers from the named ledger, and landing.fleetSetup lists the names a panel offers',
    () =>
      run(
        Effect.scoped(
          Effect.gen(function* () {
            const { fs, path, root, kernel, app } = yield* world
            // The history reads the queue's landq.conf for the branch it lands on.
            yield* fs.writeFileString(path.join(root, 'app', 'landq.conf'), confText({ fleet: path.join(root, 'app'), host: 'app-host', repo: app.repo }))
            yield* fs.writeFileString(app.ledger, row(2, 'l-second', 'refused', 'red tests reds=tests'), { flag: 'a' })
            const named = yield* kernel.invoke(landingHistory, { queue: 'my-app' }).pipe(withInvocation(alice))
            assert.deepStrictEqual(
              named.rows.map(line => [line.bookmark, line.verdict]),
              [['l-second', 'refused']],
            )
            assert.deepStrictEqual((yield* kernel.invoke(landingHistory, {}).pipe(withInvocation(alice))).rows, [])
            assert.deepStrictEqual((yield* kernel.invoke(landingFleetSetup, {}).pipe(withInvocation(alice))).queues, ['my-app'])
          }),
        ),
      ),
    20_000,
  )

  it.live(
    'a name no setting holds is refused with the names that are, and never answers with the fleet’s lines',
    () =>
      run(
        Effect.scoped(
          Effect.gen(function* () {
            const { kernel } = yield* world
            const refused = yield* kernel.invoke(landingQueue, { queue: 'other' }).pipe(withInvocation(alice), Effect.flip)
            assert.include(String(refused.message), 'no landing queue is named other')
            assert.include(JSON.stringify(refused), 'my-app')
          }),
        ),
      ),
    20_000,
  )

  it('a thread source takes no queue, a revision does, and a queue name is a plain word', () => {
    const decode = Schema.decodeUnknownExit(landingEnqueue.input)
    assert.isFalse(Exit.isSuccess(decode({ source: 'thread', thread: 't1aaaaaaaa', queue: 'my-app' })))
    assert.isTrue(Exit.isSuccess(decode({ source: 'thread', thread: 't1aaaaaaaa' })))
    assert.isTrue(Exit.isSuccess(decode({ source: 'revision', id: '4f1c9a2b7d10', bookmark: 'l-second', queue: 'my-app' })))

    const settings = (name: string) =>
      Exit.isSuccess(Schema.decodeUnknownExit(IntegrationQueueOptions)({ queues: { [name]: { ledger: '/q/landq/ledger.tsv', repo: '/q/repo' } } }))
    assert.isTrue(settings('my-app'))
    assert.isFalse(settings('My App'))
  })
})

describe('the landq.conf of a named queue', () => {
  const setup = Effect.gen(function* () {
    const at = yield* files
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const queues = NamedQueues.of({ fs: at.fs, path: at.path, spawner }, { 'my-app': at.app })
    const queue = yield* NamedQueues.find({ fs: at.fs, path: at.path, spawner, fleet: at.fleet, queues }, 'my-app')
    const fleetConf = at.path.join(at.root, 'fleet', 'landq.conf')
    yield* at.fs.writeFileString(fleetConf, confText({ fleet: at.path.join(at.root, 'fleet'), host: 'fleet-host', repo: '/fleet/repo' }))
    // The variables a fleet host sets: each one names the fleet's own queue.
    const environment = ConfigProvider.fromEnv({
      env: { LANDQ_CONFIG: fleetConf, NOTRECODE_FLEET_DIR: at.path.join(at.root, 'fleet'), LANDQ_DIR: '/fleet/landq', LANDQ_REPO: '/fleet/repo' },
    })

    return { ...at, config: queueConfigOf(queue).pipe(Effect.provideService(ConfigProvider.ConfigProvider, environment)) }
  })

  it.effect('is read from beside its ledger, whatever LANDQ_* variables name the fleet’s', () =>
    run(
      Effect.scoped(
        Effect.gen(function* () {
          const { fs, path, root, config } = yield* setup
          yield* fs.writeFileString(path.join(root, 'app', 'landq.conf'), confText({ fleet: path.join(root, 'app'), host: 'app-host', repo: '/app/repo' }))
          const read = yield* config
          assert.deepStrictEqual(read.config.landers, ['app-host'])
          assert.strictEqual(read.config.repo, '/app/repo')
          assert.strictEqual(read.config.base, 'develop')
          assert.strictEqual(read.config.directory, path.join(root, 'app', 'landq'))
        }),
      ),
    ),
  )

  it.effect('is refused when there is none, rather than answered with the fleet’s', () =>
    run(
      Effect.scoped(
        Effect.gen(function* () {
          const { config } = yield* setup
          const refused = yield* Effect.flip(config)
          assert.include(refused.message, 'the landing queue my-app has no landq.conf')
        }),
      ),
    ),
  )

  it.effect('is refused when its consumer drains another ledger than the setting names', () =>
    run(
      Effect.scoped(
        Effect.gen(function* () {
          const { fs, path, root, config } = yield* setup
          yield* fs.writeFileString(path.join(root, 'app', 'landq.conf'), confText({ fleet: path.join(root, 'moved'), host: 'app-host', repo: '/app/repo' }))
          const refused = yield* Effect.flip(config)
          assert.include(refused.message, path.join(root, 'moved', 'landq'))
          assert.include(refused.hint, path.join(root, 'moved', 'landq', 'ledger.tsv'))
        }),
      ),
    ),
  )
})
