import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * `main-check.ts --deferred-system` driven by `deferred-system-stub.sh`: the system files gates left out run on main once,
 * on a lander with no gate, and stop for a gate that starts. Two fake landers behind a fake ssh, real git clones.
 */

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

describe('main-check --deferred-system', () => {
  it.effect(
    'runs each left-out file once after the push, gives way to a gate and tells the lead a red',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const root = path.resolve(import.meta.dirname, '..', '..', '..')
        const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-deferred-system-test-' })
        const wrapper = path.join(scratch, 'main-check')
        const script = path.join(root, 'tooling/land-queue/main-check.ts')
        yield* fs.writeFileString(wrapper, `#!/usr/bin/env bash\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`)
        yield* fs.chmod(wrapper, 0o755)
        const stub = path.join(root, 'tooling/land-queue/test/deferred-system-stub.sh')
        const result = yield* Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* spawner.spawn(ChildProcess.make('bash', [stub, wrapper], { cwd: root, extendEnv: true, stdin: 'ignore' }))
            const [stdout, stderr, exitCode] = yield* Effect.all(
              [Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr)), handle.exitCode],
              { concurrency: 'unbounded' },
            )

            return { stdout, stderr, code: Number(exitCode) }
          }),
        )
        const output = `${result.stdout}${result.stderr}`
        assert.strictEqual(result.code, 0, output)
        assert.include(result.stdout, 'pass=')
        assert.include(result.stdout, ' fail=0')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // The stub runs 50 checks; on cachyos the 120 s limit ended it before it printed its pass line (run 40b2e77edd7c206a,
    // 2026-12-28), so the limit is raised to 240 s.
    240_000,
  )
})
