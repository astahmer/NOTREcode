import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, type Scope } from 'effect'
import { type CliResult, runCliIn } from '@notrecode/cli-testing'
import { type Scratch, sharingScratch } from '@notrecode/cli-testing/scratch'

/**
 * Sharing a thread on an installation with no organization reached nobody, and said so twice: "shared" first, then
 * "no organization yet … then `notre threads share <thread>`". A person cannot tell whether the share happened or what is
 * still missing, so the second line has to say what "shared" means with no organization to share with.
 */

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), 30_000)

const notre = (dirs: Scratch, args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })

const threadIdOf = (created: CliResult): string => created.stdout.split('\n')[0]?.trim() ?? ''

describe('notre threads share with no organization yet', () => {
  live('says the share reaches nobody, instead of repeating that there is no organization', () =>
    Effect.gen(function* () {
      const dirs = yield* sharingScratch
      const created = yield* notre(dirs, ['threads', 'new', 'share me'])
      assert.isTrue(created.success, created.output)
      const thread = threadIdOf(created)

      const shared = yield* notre(dirs, ['threads', 'share', thread])
      assert.isTrue(shared.success, shared.output)
      assert.include(shared.stdout, 'shared')
      assert.notInclude(shared.stdout, 'no organization yet', 'the line is about what the share reaches, not a restatement')
      assert.include(shared.stdout, 'nobody else can see it')
      assert.include(shared.stdout, 'notre orgs create <id>')
    }),
  )
})
