import * as NodeServices from '@effect/platform-node/NodeServices'
import { captureProcess } from '@notrecode/kernel/bounded-output'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path, Schedule } from 'effect'
import { launchConsumer, makeConsumerCheckout } from '../src/landing-checkout.ts'

/** A bare origin, a git clone that pushes main, and the consumer's checkouts: a jj workspace and a plain git one. */
const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-landing-checkout-' })
  const config = path.join(directory, 'jj-config.toml')
  yield* fs.writeFileString(config, '')
  // The module under test spawns jj with this process's environment: a scratch identity, never the user's config.
  Object.assign(process.env, { JJ_CONFIG: config, JJ_USER: 'Scratch', JJ_EMAIL: 'scratch@example.invalid' })
  const run = Effect.fn('scratch run')(function* (command: string, args: ReadonlyArray<string>, cwd = directory) {
    const ran = yield* captureProcess({ command, args, cwd, timeout: '30 seconds', maxBytes: 64 * 1024 })
    if (ran.exitCode !== 0) return yield* Effect.die(new Error(`${command} ${args.join(' ')}: ${ran.stderr}`))

    return ran.stdout.trim()
  })
  const work = path.join(directory, 'work')
  const push = Effect.fn('scratch push')(function* (text: string, file = 'code.ts') {
    yield* fs.makeDirectory(path.dirname(path.join(work, file)), { recursive: true })
    yield* fs.writeFileString(path.join(work, file), text)
    yield* run('git', ['-C', work, 'add', '-A'])
    yield* run('git', ['-C', work, '-c', 'user.name=Scratch', '-c', 'user.email=scratch@example.invalid', 'commit', '-q', '-m', text.trim()])
    yield* run('git', ['-C', work, 'push', '-q', 'origin', 'HEAD:refs/heads/main'])

    return yield* run('git', ['-C', work, 'rev-parse', 'HEAD'])
  })
  yield* run('git', ['init', '-q', '--bare', '-b', 'main', 'origin.git'])
  yield* run('git', ['init', '-q', '-b', 'main', 'work'])
  yield* run('git', ['-C', work, 'remote', 'add', 'origin', path.join(directory, 'origin.git')])
  const first = yield* push('v1\n')

  return { fs, path, directory, run, push, first }
})

describe('the consumer checkout', () => {
  it.live(
    'moves a clean jj workspace to main@origin, keeping its working-copy change, and leaves a dirty one alone',
    () =>
      Effect.gen(function* () {
        const t = yield* scratch
        const checkout = t.path.join(t.directory, 'jj')
        yield* t.run('jj', ['git', 'clone', '--colocate', t.path.join(t.directory, 'origin.git'), checkout])
        yield* t.run('jj', ['new', 'main@origin'], checkout)
        const self = yield* makeConsumerCheckout({ checkout })
        const change = yield* t.run('jj', ['log', '--no-graph', '-r', '@', '-T', 'change_id'], checkout)
        assert.deepStrictEqual(yield* self.behind, Option.none())

        const second = yield* t.push('v2\n')
        const move = yield* self.behind
        assert.deepStrictEqual(move, Option.some({ from: t.first, to: second }))
        assert.deepStrictEqual(yield* self.moveTo(Option.getOrThrow(move)), Option.none())
        assert.strictEqual(yield* t.fs.readFileString(t.path.join(checkout, 'code.ts')), 'v2\n')
        assert.strictEqual(yield* t.run('jj', ['log', '--no-graph', '-r', '@', '-T', 'change_id'], checkout), change)
        assert.deepStrictEqual(yield* self.behind, Option.none())

        const third = yield* t.push('v3\n')
        yield* t.fs.writeFileString(t.path.join(checkout, 'code.ts'), 'edited here\n')
        assert.deepStrictEqual(yield* self.moveTo({ from: second, to: third }), Option.some('its working copy has changes: left as it is'))
        assert.strictEqual(yield* t.fs.readFileString(t.path.join(checkout, 'code.ts')), 'edited here\n')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    'fast-forwards a plain git checkout, and never moves one whose commit is not on main',
    () =>
      Effect.gen(function* () {
        const t = yield* scratch
        const checkout = t.path.join(t.directory, 'plain')
        yield* t.run('git', ['clone', '-q', t.path.join(t.directory, 'origin.git'), checkout])
        yield* t.run('git', ['-C', checkout, 'checkout', '-q', '--detach'])
        const self = yield* makeConsumerCheckout({ checkout })
        const second = yield* t.push('v2\n')
        assert.deepStrictEqual(yield* self.moveTo(Option.getOrThrow(yield* self.behind)), Option.none())
        assert.strictEqual(yield* t.run('git', ['-C', checkout, 'rev-parse', 'HEAD']), second)

        yield* t.run('git', [
          '-C',
          checkout,
          '-c',
          'user.name=Scratch',
          '-c',
          'user.email=scratch@example.invalid',
          'commit',
          '-q',
          '--allow-empty',
          '-m',
          'local',
        ])
        const local = yield* t.run('git', ['-C', checkout, 'rev-parse', 'HEAD'])
        const third = yield* t.push('v3\n')
        assert.deepStrictEqual(yield* self.moveTo({ from: local, to: third }), Option.some(`${local.slice(0, 12)} is not on main: left as it is`))
        assert.strictEqual(yield* t.run('git', ['-C', checkout, 'rev-parse', 'HEAD']), local)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )
  it.live(
    'compares main with the commit it started from, so a checkout moved by hand still hands over once',
    () =>
      Effect.gen(function* () {
        const t = yield* scratch
        const checkout = t.path.join(t.directory, 'plain')
        yield* t.run('git', ['clone', '-q', t.path.join(t.directory, 'origin.git'), checkout])
        yield* t.run('git', ['-C', checkout, 'checkout', '-q', '--detach'])
        const self = yield* makeConsumerCheckout({ checkout })
        const second = yield* t.push('v2\n')
        yield* t.run('git', ['-C', checkout, 'fetch', '-q', 'origin', 'main'])
        yield* t.run('git', ['-C', checkout, 'checkout', '-q', '--detach', second])

        const move = yield* self.behind
        assert.deepStrictEqual(move, Option.some({ from: t.first, to: second }))
        assert.deepStrictEqual(yield* self.moveTo(Option.getOrThrow(move)), Option.none())
        assert.strictEqual(yield* t.run('git', ['-C', checkout, 'rev-parse', 'HEAD']), second)
        assert.deepStrictEqual(yield* self.behind, Option.none())
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )
  it.live(
    'reads main as ahead only when it changed a file the consumer runs',
    () =>
      Effect.gen(function* () {
        const t = yield* scratch
        yield* t.push(`console.log('code.ts')\n`, 'tooling/land-queue/consumer-runs.ts')
        const checkout = t.path.join(t.directory, 'plain')
        yield* t.run('git', ['clone', '-q', t.path.join(t.directory, 'origin.git'), checkout])
        const from = yield* t.run('git', ['-C', checkout, 'rev-parse', 'HEAD'])
        const self = yield* makeConsumerCheckout({ checkout })

        yield* t.push('unrelated\n', 'apps/tui/other.ts')
        assert.deepStrictEqual(yield* self.behind, Option.none())

        const runs = yield* t.push('v2\n')
        assert.deepStrictEqual(yield* self.behind, Option.some({ from, to: runs }))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )
})

describe('the consumer launch', () => {
  it.live(
    'starts a consumer that outlives the launch: closing the launch ends no process of the consumer',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-launch-consumer-' })
        const launcher = path.join(directory, 'landq.sh')
        const pidFile = path.join(directory, 'pid')
        yield* fs.writeFileString(launcher, `echo $$ >"${pidFile}"\nexec sleep 30\n`)
        Object.assign(process.env, { LANDQ_LAUNCHER: launcher })
        yield* launchConsumer({ directory })

        const pid = Number(
          yield* fs.readFileString(pidFile).pipe(
            Effect.filterOrFail(text => text.trim() !== ''),
            Effect.retry({ schedule: Schedule.spaced('50 millis'), times: 100 }),
          ),
        )
        yield* Effect.addFinalizer(() => Effect.ignore(Effect.try(() => process.kill(pid, 'SIGKILL'))))
        assert.isTrue(yield* Effect.try(() => process.kill(pid, 0)).pipe(Effect.orElseSucceed(() => false)), `consumer ${String(pid)} still runs`)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )
})
