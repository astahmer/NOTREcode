import * as NodeServices from '@effect/platform-node/NodeServices'
import { captureProcess } from '@notrecode/kernel/bounded-output'
import { afterEach, assert, describe, it, vi } from '@effect/vitest'
import { Effect, FileSystem, Option, Path, Schedule } from 'effect'
import { launchConsumer, makeConsumerCheckout } from '../src/landing-checkout.ts'
import { readyFolder, withoutMaintenance } from '@notrecode/kernel-test/ready-folder'

const run = Effect.fn('scratch run')(function* (command: string, args: ReadonlyArray<string>, cwd: string) {
  const ran = yield* captureProcess({ command, args, cwd, timeout: '30 seconds', maxBytes: 64 * 1024 })
  if (ran.exitCode !== 0) return yield* Effect.die(new Error(`${command} ${args.join(' ')}: ${ran.stderr}`))

  return ran.stdout.trim()
})

/** Commits one file in the clone of `directory` and pushes it to its origin's main. */
const pushFile = Effect.fn('scratch push')(function* (input: { readonly directory: string; readonly text: string; readonly file: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const work = path.join(input.directory, 'work')
  yield* fs.makeDirectory(path.dirname(path.join(work, input.file)), { recursive: true })
  yield* fs.writeFileString(path.join(work, input.file), input.text)
  yield* run('git', ['add', '-A'], work)
  yield* run('git', ['-c', 'user.name=Scratch', '-c', 'user.email=scratch@example.invalid', 'commit', '-q', '-m', input.text.trim()], work)
  yield* run('git', ['push', '-q', 'origin', 'HEAD:refs/heads/main'], work)

  return yield* run('git', ['rev-parse', 'HEAD'], work)
})

/** A bare origin and a git clone that pushed one commit to its main. */
const copyOrigin = readyFolder(directory =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const origin = path.join(directory, 'origin.git')
    const work = path.join(directory, 'work')
    yield* run('git', ['init', '-q', '--bare', '-b', 'main', origin], directory)
    yield* run('git', ['init', '-q', '-b', 'main', work], directory)
    yield* run('git', ['remote', 'add', 'origin', origin], work)
    yield* withoutMaintenance(path.join(origin, 'config'))
    yield* withoutMaintenance(path.join(work, '.git', 'config'))
    yield* pushFile({ directory, text: 'v1\n', file: 'code.ts' })
  }),
)

/** A copy of them; each case adds the consumer's checkout, a jj workspace or a plain git one. */
const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-landing-checkout-' })
  yield* copyOrigin(directory)
  const config = path.join(directory, 'jj-config.toml')
  yield* fs.writeFileString(config, '')
  // The module under test spawns jj with this process's environment: a scratch identity, never the user's config.
  vi.stubEnv('JJ_CONFIG', config).stubEnv('JJ_USER', 'Scratch').stubEnv('JJ_EMAIL', 'scratch@example.invalid')

  return {
    fs,
    path,
    directory,
    run: (command: string, args: ReadonlyArray<string>, cwd = directory) => run(command, args, cwd),
    push: (text: string, file = 'code.ts') => pushFile({ directory, text, file }),
    first: yield* run('git', ['rev-parse', 'HEAD'], path.join(directory, 'work')),
  }
})

// Test files share a worker: a later file must not find these paths, which are gone by then.
afterEach(() => void vi.unstubAllEnvs())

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
        assert.deepStrictEqual(move, Option.some({ from: t.first, to: second, drain: true, changed: 'the changed files could not be read' }))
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
        assert.deepStrictEqual(move, Option.some({ from: t.first, to: second, drain: true, changed: 'the changed files could not be read' }))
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
        assert.deepStrictEqual(yield* self.behind, Option.some({ from, to: runs, drain: false, changed: 'code.ts' }))
        // Planted fault: fetch again in `moveTo`, and the move fails on an origin that no longer answers.
        yield* t.fs.rename(t.path.join(t.directory, 'origin.git'), t.path.join(t.directory, 'away.git'))
        assert.deepStrictEqual(yield* self.moveTo({ from, to: runs }), Option.none())
        assert.strictEqual(yield* t.run('git', ['-C', checkout, 'rev-parse', 'HEAD']), runs)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  for (const own of ['plugins/integration-queue/src/lane.ts', 'tooling/land-queue/land-git.sh', 'tooling/land-line/run.ts'])
    it.live(
      `holds new batches back when main changed ${own}, also beside a file the queue only imports`,
      () =>
        Effect.gen(function* () {
          const t = yield* scratch
          yield* t.push(`console.log('code.ts\\n${own}')\n`, 'tooling/land-queue/consumer-runs.ts')
          const checkout = t.path.join(t.directory, 'plain')
          yield* t.run('git', ['clone', '-q', t.path.join(t.directory, 'origin.git'), checkout])
          const from = yield* t.run('git', ['-C', checkout, 'rev-parse', 'HEAD'])
          const self = yield* makeConsumerCheckout({ checkout })

          yield* t.push('v2\n')
          const to = yield* t.push('changed\n', own)
          assert.deepStrictEqual(yield* self.behind, Option.some({ from, to, drain: true, changed: own }))
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      60_000,
    )

  for (const { answer, drain } of [
    { answer: 'same', drain: false },
    { answer: 'effect@4.2.2', drain: true },
    { answer: undefined, drain: true },
  ])
    it.live(
      `${drain ? 'holds new batches back for' : 'does not move for'} a lockfile whose packages read ${answer ?? 'as an error'}`,
      () =>
        Effect.gen(function* () {
          const t = yield* scratch
          yield* t.push(`console.log('code.ts\\npnpm-lock.yaml')\n`, 'tooling/land-queue/consumer-runs.ts')
          const script = 'tooling/land-queue/consumer-packages.ts'
          yield* t.push(
            `import expected from './expected.json' with { type: 'json' }\nconst asked = process.argv.slice(2).join(' ')\nconsole.log(asked === expected ? '${answer ?? 'same'}' : 'asked about ' + asked)\n${answer === undefined ? 'process.exitCode = 1\n' : ''}`,
            script,
          )
          const checkout = t.path.join(t.directory, 'plain')
          yield* t.run('git', ['clone', '-q', t.path.join(t.directory, 'origin.git'), checkout])
          const from = yield* t.run('git', ['-C', checkout, 'rev-parse', 'HEAD'])
          const self = yield* makeConsumerCheckout({ checkout })

          const locked = yield* t.push('changed\n', 'pnpm-lock.yaml')
          const changed = `pnpm-lock.yaml: ${answer ?? 'its packages could not be compared'}`
          const expected = drain ? Option.some({ from, to: locked, drain, changed }) : Option.none()
          const stub = t.path.join(checkout, script)
          const expect = (to: string) => t.fs.writeFileString(t.path.join(t.path.dirname(stub), 'expected.json'), `"${from} ${to}"`)
          yield* expect(locked)
          assert.deepStrictEqual(yield* self.behind, expected, 'asked about both commits')
          const text = yield* t.fs.readFileString(stub)
          yield* t.fs.writeFileString(stub, `console.log('asked twice')\n`)
          assert.deepStrictEqual(yield* self.behind, expected, 'the first answer is kept')
          yield* t.fs.writeFileString(stub, text)

          const both = yield* t.push('v2\n')
          yield* expect(both)
          assert.deepStrictEqual(yield* self.behind, Option.some({ from, to: both, drain, changed: drain ? changed : 'code.ts' }))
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
        vi.stubEnv('LANDQ_LAUNCHER', launcher)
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
