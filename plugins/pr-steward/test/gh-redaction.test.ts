import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeGithubGh } from '@notrecode/host/github-cli'
import { Effect, FileSystem, Path } from 'effect'
import { GhFailed } from '../src/contracts.ts'
import { makeGh } from '../src/gh.ts'

/** A `gh` that prints a token and a credentialed address on stderr, then exits 4: the words a failed call leaves behind. */
const failingGh = `#!/bin/sh
printf 'denied for gho_FAKEFAKEFAKE000 at https://user:secret@example.test/acme/app\\n' >&2
exit 4
`

describe('the steward’s gh failures', () => {
  it.effect('keep a token and an address’s user part out of the error text', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-steward-gh-' })
      const gh = path.join(dir, 'gh')
      yield* fs.writeFileString(gh, failingGh)
      yield* fs.chmod(gh, 0o755)

      const runner = yield* makeGithubGh()
      const failure = yield* Effect.flip(makeGh(runner, { gh, repo: 'acme/app', number: 12 }).view)

      assert.instanceOf(failure, GhFailed)
      assert.strictEqual(failure.message, 'gh pr view acme/app#12 exited 4: denied for [token] at https://example.test/acme/app')
      assert.notInclude(failure.message, 'gho_')
      assert.notInclude(failure.message, 'secret')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
