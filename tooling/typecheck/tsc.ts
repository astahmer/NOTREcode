import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Host } from '@notrecode/host'
import { Effect, Path, Runtime, Schema, Stdio } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Orchestrator } from '../test-remote/orchestrator.ts'

/**
 * `node --run typecheck:tsc`: TypeScript 7's own `tsc` over the whole repository, the reference run tsrs is measured
 * against ([verification/bench/typecheck](../../verification/bench/typecheck/README.md)).
 *
 * It goes through this program for one reason: the fleet guard has to answer before the checker starts. On a machine with
 * fleet workers configured the run is refused, as every other typecheck entry there is (2026-12-22); on CI, a fleet host
 * or with `--allow-local` / NOTRECODE_TEST_REMOTE_ALLOW_LOCAL=1 it starts tsc with the heap cap the Go binary needs.
 */

/** TypeScript 7's `tsc` is a Go binary with no heap bound of its own: the cap every path in this repository sets. */
const defaultCap = '4GiB'

class TscFailed extends Schema.TaggedError<TscFailed>()('TscFailed', { message: Schema.String, hint: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 1
  override readonly [Runtime.errorReported] = false
}

const program = Effect.gen(function* () {
  const path = yield* Path.Path
  const host = yield* Host
  const root = path.resolve(import.meta.dirname, '..', '..')
  const args = (yield* (yield* Stdio.Stdio).args).filter(arg => arg !== '')
  // `--allow-local` is the guard's opt-in and never a tsc flag; everything else goes to tsc.
  const allowLocal = args.includes('--allow-local')
  const extra = args.filter(arg => arg !== '--allow-local')
  yield* Orchestrator.refuseLocalTypecheck({ cwd: root, allowLocal })
  const cap = (yield* host.env)['GOMEMLIMIT'] ?? defaultCap
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  // One scope around the spawn and its exit code: a scope that closed after `spawn` would kill the checker it started.
  const code = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(
          host.execPath,
          [path.join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '--noEmit', '--checkers', '4', '-p', 'tsconfig.json', ...extra],
          {
            cwd: root,
            env: { GOMEMLIMIT: cap },
            extendEnv: true,
            // tsc's own output, in tsc's own colours: the run is the reference, so nothing here reformats it.
            stdin: 'inherit',
            stdout: 'inherit',
            stderr: 'inherit',
          },
        ),
      )

      return Number(yield* handle.exitCode)
    }),
  )
  if (code === 0) return
  return yield* new TscFailed({ message: `tsc exited ${String(code)}`, hint: 'Fix the errors tsc printed above, then run node --run typecheck again.' })
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
