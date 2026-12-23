import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * `main-check.ts` driven by the own script's checks (`main-check-stub.sh`): one scratch origin, a fake ssh/scp lander
 * and real git, its worktree repair and the known-reds / static-diagnostics artifacts.
 */

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

/** The script's parts, each with its own scratch origin and lander. */
const parts = [
  ['config', 'takes every location from landq.conf and names the step that ended an incomplete run'],
  ['lander', 'installs the map and known reds, repairs its worktree and pauses after an incomplete run'],
  ['base-status', 'writes the static diagnostics on their own and gives way to a gate'],
  ['turns', 'checks one commit at a time, the newest one, and holds until the time it is given'],
  ['reruns', 'reruns every red file once, alone, before it calls it a red'],
  ['limit', 'ends at its total limit and never calls what did not run green'],
  ['new-code', 'leaves the next commit to a new process once its own code changed'],
] as const

// Side by side: each part mostly waits for the processes it starts. One part takes up to 20 s on an idle machine and
// several times that beside a landing gate, hence the limit.
describe.concurrent('main-check', () => {
  it.effect.each(parts)(
    '%s: %s',
    ([part]) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const root = path.resolve(import.meta.dirname, '..', '..', '..')
        const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-main-check-test-' })
        const wrapper = path.join(scratch, 'main-check')
        const script = path.join(root, 'tooling/land-queue/main-check.ts')
        yield* fs.writeFileString(wrapper, `#!/usr/bin/env bash\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`)
        yield* fs.chmod(wrapper, 0o755)
        const stub = path.join(root, 'tooling/land-queue/test/main-check-stub.sh')
        const result = yield* Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* spawner.spawn(ChildProcess.make('bash', [stub, wrapper, part], { cwd: root, extendEnv: true, stdin: 'ignore' }))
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
    120_000,
  )
})
