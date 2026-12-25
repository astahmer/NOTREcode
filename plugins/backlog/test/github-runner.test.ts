import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { TrackerSource } from '../src/contracts.ts'
import { makeGithubGh } from '../src/trackers/github.ts'

const source = (script: string): TrackerSource => ({
  id: 'gh',
  kind: 'github',
  repo: 'owner/name',
  command: globalThis.process.execPath,
  args: ['-e', script, '--'],
})

describe('the gh runner the GitHub readers share', () => {
  it.live('says an answer was too long to read, instead of reading its first part as broken JSON', () =>
    Effect.gen(function* () {
      const gh = yield* makeGithubGh()
      const error = yield* Effect.flip(gh(source('process.stdout.write("[" + "1,".repeat(5 * 1024 * 1024) + "1]")'), ['issue', 'list']))
      assert.strictEqual(error.message, 'gh issue list printed more than the 8 MiB read from it, so nothing of it was used')
      assert.include(error.hint, '`labels`')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('keeps the reason of a call that fails', () =>
    Effect.gen(function* () {
      const gh = yield* makeGithubGh()
      const error = yield* Effect.flip(gh(source('process.stderr.write("not logged in"); process.exit(4)'), ['issue', 'list']))
      assert.strictEqual(error.message, 'gh issue list exited 4: not logged in')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
