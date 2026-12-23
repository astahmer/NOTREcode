import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

/**
 * The filters of `notre threads list` are generated from the operation's input Schema, so a field without a description
 * prints as a bare flag. `--all` is the one that shows archived threads: a person who archived their only thread reads
 * "no threads yet" and has no way to find it again unless the flag says what it does.
 */

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), 30_000)

const notre = (dirs: Scratch, args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })

describe('notre threads list --help', () => {
  live('describes the filter that shows archived threads, the project filter and the cursor', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      // One generated command writes the manifest `--help` reads; help itself never boots the runtime.
      const warmed = yield* notre(dirs, ['threads', 'list'])
      assert.isTrue(warmed.success, warmed.output)

      const help = yield* notre(dirs, ['threads', 'list', '--help'])
      assert.isTrue(help.success, help.output)
      assert.include(help.stdout, '--all')
      assert.include(help.stdout, 'Include archived threads; omitted hides them.')
      assert.include(help.stdout, "Only this project’s threads; `''` for the threads with no project; omit for every project.")
      assert.include(help.stdout, 'The `next` of the previous page; omit for the first page.')
    }),
  )
})
