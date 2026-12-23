import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { BootTrace } from '@notrecode/kernel/boot-trace'
import { Effect, FileSystem, Path, type Scope } from 'effect'
import { runMainIn } from '@notrecode/cli-testing'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

/**
 * One boot per invocation: the runtime a stale manifest needs is the runtime the command runs on. `notre threads list` on a
 * fresh home resolved plugins twice from sources (2 643 ms + 11 ms), because the boot that wrote the manifest closed and
 * `threads list` booted its own. The boot now hands its kernel to the command (`SharedRuntime`) and closes when the
 * command ends.
 *
 * `BootTrace` rows are module-global, so every case counts the rows its own run added and this file holds no other run.
 */
BootTrace.enable()

/** The `plugin resolution` rows so far: one per boot of a profile. */
const resolutions = () =>
  BootTrace.report()
    .split('\n')
    .filter(line => line.trim().startsWith('plugin resolution')).length

const live = (name: string, test: (dirs: Scratch) => Effect.Effect<void, unknown, FileSystem.FileSystem | Path.Path | Scope.Scope>) =>
  it.live(
    name,
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* test(dirs)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie),
    60_000,
  )

const list = (dirs: Scratch) => runMainIn({ home: dirs.home, project: dirs.project, args: ['threads', 'list'] })

describe('a command whose manifest needed a boot runs on that boot', () => {
  live('a fresh home: threads list resolves plugins once, not twice', dirs =>
    Effect.gen(function* () {
      const before = resolutions()
      const run = yield* list(dirs)
      assert.strictEqual(run.exitCode, 0, run.output)
      assert.strictEqual(resolutions() - before, 1, 'the boot that wrote the manifest served the command')
    }),
  )

  live('a config that names a plugin: still one boot', dirs =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* fs.writeFileString(path.join(dirs.home, 'config.json'), `${JSON.stringify({ plugins: { builtin: { backlog: { enabled: true } } } })}\n`)
      const before = resolutions()
      const run = yield* list(dirs)
      assert.strictEqual(run.exitCode, 0, run.output)
      assert.strictEqual(resolutions() - before, 1, 'one runtime, whatever the config names')
    }),
  )
})
