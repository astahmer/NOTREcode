import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

const tempDirectories = (options: { readonly fs: FileSystem.FileSystem; readonly root: string }) =>
  Effect.gen(function* () {
    const entries = yield* options.fs.readDirectory(options.root).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))

    return entries.filter(entry => entry.startsWith('notre-config-')).toSorted()
  })

it.live(
  'notre config edit removes its temporary directory when the edit is invalid',
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = yield* scratch
      // The system temp root: `makeTempDirectory` creates under it, so a scoped directory of our own names its parent
      // without hard-coding `/tmp` (macOS keeps its temp directories under `/var/folders`).
      const root = path.dirname(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-config-edit-root-' }))
      const before = yield* tempDirectories({ fs, root })

      const broken = yield* runCliIn({
        home: home.home,
        project: home.project,
        args: ['config', 'edit'],
        env: { EDITOR: `echo '{"server":{"port":"nine"}}' >` },
      })

      assert.isFalse(broken.success, broken.output)
      assert.include(broken.failure?.message, 'nothing was written')
      assert.notInclude(broken.failure?.hint ?? '', 'notre-config-', 'the hint names no temporary file the run already removed')
      // The leak: a refused edit used to leave its `notre-config-*` directory in the system temp root for good.
      const after = yield* tempDirectories({ fs, root })
      assert.deepStrictEqual(
        after.filter(entry => !before.includes(entry)),
        [],
        'the invalid edit leaves no notre-config-* directory behind',
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  20_000,
)
