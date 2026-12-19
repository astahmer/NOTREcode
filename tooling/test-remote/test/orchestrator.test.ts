import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { ConfigProvider, Effect, Exit, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Orchestrator } from '../orchestrator.ts'

/**
 * Overnight 2026-12-19 children ran the whole-repository typecheck and lint on the M4 that hosts every agent thread. The
 * machine with fleet workers configured refuses both unless the caller opts in, and names the fleet command instead.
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

const spawnCli = (input: { readonly args: ReadonlyArray<string>; readonly cwd: string; readonly env: Record<string, string> }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const child = yield* spawner.spawn(ChildProcess.make('node', input.args, { cwd: input.cwd, env: input.env, extendEnv: true, stdin: 'ignore' }))
    const [stderr, code] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode], { concurrency: 'unbounded' })

    return { stderr, code: Number(code) }
  }).pipe(Effect.scoped)

describe('Orchestrator', () => {
  it.effect('refuses on a machine with fleet workers, and runs in CI, on a fleet host or with the explicit opt-in', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-orchestrator-' })
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-orchestrator-cwd-' })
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

  it.live(
    'node --run typecheck:all and node --run lint refuse on the orchestrator before they start, and print the fleet command',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const root = path.resolve(import.meta.dirname, '..', '..', '..')
        const env = { CI: '', NOTRECODE_TEST_REMOTE_ALLOW_LOCAL: '', NOTRECODE_TEST_REMOTE_WORKERS: 'w=w' }
        const typecheck = yield* spawnCli({ args: ['tooling/typecheck/main.ts', '--all', '--no-cache'], cwd: root, env })
        assert.strictEqual(typecheck.code, 2, typecheck.stderr)
        assert.include(typecheck.stderr, 'Run it on the fleet: node --run test:remote -- typecheck')
        const lint = yield* spawnCli({ args: ['tooling/lint-all/main.ts'], cwd: root, env })
        assert.strictEqual(lint.code, 2, lint.stderr)
        assert.include(lint.stderr, 'Run it on the fleet: node --run test:remote -- preflight')
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )
})
