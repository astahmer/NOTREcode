import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

describe('notre plugins create', () => {
  it.live(
    'scaffolds, tests and activates a plugin; the next command runs its operation',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        // Inside this package: the installed copy resolves `@notrecode/kernel` and `effect` from its node_modules.
        const root = path.join(import.meta.dirname, '..', '.runtime', `create-${WallClock.randomId()}`)
        yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(root, { recursive: true })))
        const home = path.join(root, 'home')
        const project = path.join(root, 'project')
        yield* fs.makeDirectory(project, { recursive: true })
        // `--grant trusted`: this test claims the scaffold, its tests and the activation. Isolated is the default and the
        // activation would be refused on a host whose network sandbox cannot run (the GitHub runner forbids unprivileged
        // user namespaces); the isolation tiers have their own tests.
        const created = yield* runCliIn({
          home,
          project,
          args: ['plugins', 'create', 'notes-demo', '--description', 'Demo notes.', '--activate', '--grant', 'trusted'],
        })
        assert.isTrue(created.success, `${created.output}${created.failure?.message ?? ''}`)
        assert.include(created.stdout, 'tests passed (exit 0)')
        assert.include(created.stdout, 'activated notes-demo 0.1.0')
        const answered = yield* runCliIn({ home, project, args: ['ops', 'run', 'notes-demo.hello', '{"name":"Ada"}'] })
        assert.isTrue(answered.success, answered.output)
        assert.include(answered.stdout, 'Hello, Ada!')
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'plugins-create',
          command: 'notre plugins create notes-demo --description "Demo notes." --activate --grant trusted',
          text: `${created.output}\n$ notre ops run notes-demo.hello '{"name":"Ada"}'\n${answered.output}`.replaceAll(/generation \d+/gu, 'generation <n>'),
          replace: [[root, '<tmp>']],
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Spawns vitest on the scaffold, then boots the runtime twice.
    60_000,
  )
})
