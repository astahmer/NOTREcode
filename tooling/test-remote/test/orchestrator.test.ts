import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { ConfigProvider, Effect, Exit, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Orchestrator } from '../orchestrator.ts'

/**
 * Overnight 2026-12-19 children ran the whole-repository typecheck and lint on the M4 that hosts every agent thread. The
 * machine with fleet workers configured refuses both unless the caller opts in, and names the fleet command instead.
 *
 * A scoped typecheck, a `--no-cache` one and `typecheck:tsc` start the same multi-GiB checker, so they are refused the
 * same way (2026-12-22): the whole-repository entry was the only one guarded, and agents ran the other three all day.
 */

const guard = (input: { readonly cwd: string; readonly env: Record<string, string>; readonly allowLocal?: boolean }) =>
  Effect.exit(
    Orchestrator.refuseWholeRepo({
      cwd: input.cwd,
      what: 'typecheck',
      fleet: 'node --run test:remote -- typecheck',
      scoped: 'node --run typecheck -- <package>',
      allowLocal: input.allowLocal ?? false,
    }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: input.env })))),
  )

const typecheckGuard = (input: { readonly cwd: string; readonly env: Record<string, string>; readonly allowLocal?: boolean }) =>
  Effect.exit(
    Orchestrator.refuseLocalTypecheck({ cwd: input.cwd, allowLocal: input.allowLocal ?? false }).pipe(
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: input.env }))),
    ),
  )

const spawnCli = (input: { readonly args: ReadonlyArray<string>; readonly cwd: string; readonly env: Record<string, string> }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const child = yield* spawner.spawn(ChildProcess.make('node', input.args, { cwd: input.cwd, env: input.env, extendEnv: true, stdin: 'ignore' }))
    const [stderr, code] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode], { concurrency: 'unbounded' })

    return { stderr, code: Number(code) }
  }).pipe(Effect.scoped)

/** A scratch home that holds no worker list: the fleet host and the lone laptop, and never this machine's own config. */
const scratchHome = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-orchestrator-home-' })

  return { home, cwd: yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-orchestrator-cwd-' }), path, fs }
})

describe('Orchestrator', () => {
  it.effect('refuses on a machine with fleet workers, and runs in CI, on a fleet host or with the explicit opt-in', () =>
    Effect.gen(function* () {
      const { home, cwd, path, fs } = yield* scratchHome
      const fleetHost = { NOTRECODE_HOME: home, HOME: home }
      assert.isTrue(Exit.isSuccess(yield* guard({ cwd, env: fleetHost })), 'no worker configured: a fleet host or a lone laptop')

      yield* fs.writeFileString(path.join(home, 'test-workers.json'), '{"workers":[{"name":"w","ssh":"w"}]}')
      const refused = yield* guard({ cwd, env: fleetHost })
      assert.isTrue(Exit.isFailure(refused))
      assert.include(String(Exit.isFailure(refused) ? refused.cause : ''), 'node --run test:remote -- typecheck')
      assert.isTrue(Exit.isFailure(yield* guard({ cwd, env: { NOTRECODE_TEST_REMOTE_WORKERS: 'w=w' } })), 'workers named in the environment')
      assert.isTrue(Exit.isSuccess(yield* guard({ cwd, env: { ...fleetHost, CI: 'true' } })))
      assert.isTrue(Exit.isSuccess(yield* guard({ cwd, env: fleetHost, allowLocal: true })))
      assert.isTrue(Exit.isSuccess(yield* guard({ cwd, env: { ...fleetHost, NOTRECODE_TEST_REMOTE_ALLOW_LOCAL: '1' } })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('refuses every local typecheck on that machine, not only the whole-repository one', () =>
    Effect.gen(function* () {
      const { home, cwd, path, fs } = yield* scratchHome
      const fleetHost = { NOTRECODE_HOME: home, HOME: home }
      assert.isTrue(Exit.isSuccess(yield* typecheckGuard({ cwd, env: fleetHost })), 'no worker configured: a fleet host or a lone laptop')

      yield* fs.writeFileString(path.join(home, 'test-workers.json'), '{"workers":[{"name":"w","ssh":"w"}]}')
      const refused = yield* typecheckGuard({ cwd, env: fleetHost })
      assert.isTrue(Exit.isFailure(refused), 'a scoped typecheck starts the same checker as the whole-repository one')
      const message = String(Exit.isFailure(refused) ? refused.cause : '')
      assert.include(message, 'Run it on the fleet: node --run test:remote -- typecheck')
      assert.notInclude(message, 'Or scope it here')
      assert.isTrue(Exit.isFailure(yield* typecheckGuard({ cwd, env: { NOTRECODE_TEST_REMOTE_WORKERS: 'w=w' } })), 'workers named in the environment')
      assert.isTrue(Exit.isSuccess(yield* typecheckGuard({ cwd, env: { ...fleetHost, CI: 'true' } })))
      assert.isTrue(Exit.isSuccess(yield* typecheckGuard({ cwd, env: fleetHost, allowLocal: true })))
      assert.isTrue(Exit.isSuccess(yield* typecheckGuard({ cwd, env: { ...fleetHost, NOTRECODE_TEST_REMOTE_ALLOW_LOCAL: '1' } })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('sends the focused runners typecheck step to the fleet only with workers configured and no opt-in', () =>
    Effect.gen(function* () {
      const { home, cwd, path, fs } = yield* scratchHome
      const fleetHost = { NOTRECODE_HOME: home, HOME: home }
      const fleetOf = (env: Record<string, string>) =>
        Orchestrator.typechecksOnFleet(cwd).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))))
      assert.isFalse(yield* fleetOf(fleetHost), 'no worker configured: a fleet host or a lone laptop')
      assert.strictEqual(String(Orchestrator.typecheckStep(false)), String(['node', '--run', 'typecheck']))

      yield* fs.writeFileString(path.join(home, 'test-workers.json'), '{"workers":[{"name":"w","ssh":"w"}]}')
      assert.isTrue(yield* fleetOf(fleetHost), 'workers configured: the fleet answers the typecheck')
      // CI is the worker's own environment (`test:remote` exports it): a preflight there stays local and never bounces.
      assert.isFalse(yield* fleetOf({ ...fleetHost, CI: '1' }), 'a fleet worker runs its own typecheck, it does not bounce it')
      assert.isFalse(yield* fleetOf({ ...fleetHost, NOTRECODE_TEST_REMOTE_ALLOW_LOCAL: '1' }), 'the explicit opt-in keeps it local')
      assert.strictEqual(String(Orchestrator.typecheckStep(true)), String(['node', '--run', 'test:remote', '--', 'typecheck']))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live(
    'node --run typecheck:all and node --run lint refuse on the orchestrator before they start, and print the fleet command',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const root = path.resolve(import.meta.dirname, '..', '..', '..')
        const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: 'notrecode-orchestrator-home-' })
        const env = { CI: '', NOTRECODE_TEST_REMOTE_ALLOW_LOCAL: '', NOTRECODE_TEST_REMOTE_WORKERS: 'w=w', NOTRECODE_HOME: home, HOME: home }
        const typecheck = yield* spawnCli({ args: ['tooling/typecheck/main.ts', '--all', '--no-cache'], cwd: root, env })
        assert.strictEqual(typecheck.code, 2, typecheck.stderr)
        assert.include(typecheck.stderr, 'Run it on the fleet: node --run test:remote -- typecheck')
        const lint = yield* spawnCli({ args: ['tooling/lint-all/main.ts'], cwd: root, env })
        assert.strictEqual(lint.code, 2, lint.stderr)
        assert.include(lint.stderr, 'Run it on the fleet: node --run test:remote -- preflight')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'a scoped run, a --no-cache one and typecheck:tsc refuse too, each naming the fleet command and starting no checker',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const fs = yield* FileSystem.FileSystem
        const root = path.resolve(import.meta.dirname, '..', '..', '..')
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-orchestrator-home-' })
        const env = { CI: '', NOTRECODE_TEST_REMOTE_ALLOW_LOCAL: '', NOTRECODE_TEST_REMOTE_WORKERS: 'w=w', NOTRECODE_HOME: home, HOME: home }
        // `node --run` reports any child failure as 1; the entry points themselves exit 2 (`LocalRunRefused`).
        const entries = [
          { label: 'node --run typecheck -- <pkg>', args: ['--run', 'typecheck', '--', 'packages/host'], code: 1 },
          { label: 'node tooling/typecheck/main.ts <pkg>', args: ['tooling/typecheck/main.ts', 'packages/host'], code: 2 },
          { label: 'node tooling/typecheck/main.ts --include', args: ['tooling/typecheck/main.ts', '--include', 'packages/host'], code: 2 },
          { label: 'node tooling/typecheck/main.ts --no-cache', args: ['tooling/typecheck/main.ts', '--no-cache'], code: 2 },
          { label: 'typecheck:tsc', args: ['tooling/typecheck/tsc.ts'], code: 2 },
        ]
        yield* Effect.forEach(
          entries,
          entry =>
            Effect.gen(function* () {
              const run = yield* spawnCli({ args: entry.args, cwd: root, env })
              assert.strictEqual(run.code, entry.code, `${entry.label}: ${run.stderr}`)
              assert.include(run.stderr, 'Run it on the fleet: node --run test:remote -- typecheck', entry.label)
            }),
          { concurrency: 1, discard: true },
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    120_000,
  )
})
