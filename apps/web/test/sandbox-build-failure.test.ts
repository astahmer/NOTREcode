import { assert, describe, it } from '@effect/vitest'
import { Console, Effect } from 'effect'
import { SandboxBuildFailed } from '../sandbox/serve.ts'

/**
 * A viewer that did not build says why on stderr (`apps/web/sandbox/main.ts`): a page test that starts it reads stdout for
 * the address alone and pipes stderr into its log, so the Vite or stylesheet error is the line a person reads there.
 */

const heard = () => {
  const said = { stdout: '', stderr: '' }
  const console: Console.Console = Object.assign(Object.create(globalThis.console), {
    log: (...parts: ReadonlyArray<unknown>) => {
      said.stdout += `${parts.join(' ')}\n`
    },
    error: (...parts: ReadonlyArray<unknown>) => {
      said.stderr += `${parts.join(' ')}\n`
    },
  })
  return { said, console }
}

describe('the scene viewer build failure', () => {
  it.effect('says its reason and its recovery on stderr, and still fails', () =>
    Effect.gen(function* () {
      const { said, console } = heard()
      const failure = new SandboxBuildFailed({ reason: '[vite]: Rolldown failed to resolve import "./missing.ts"', hint: 'Fix the scene, then run again.' })
      const exit = yield* SandboxBuildFailed.said(Effect.fail(failure)).pipe(Effect.provideService(Console.Console, console), Effect.flip)

      assert.strictEqual(exit, failure)
      assert.strictEqual(
        said.stderr,
        'the scene viewer did not build: [vite]: Rolldown failed to resolve import "./missing.ts"\nFix the scene, then run again.\n',
      )
      assert.strictEqual(said.stdout, '')
    }),
  )

  it.effect('says nothing for a build that worked', () =>
    Effect.gen(function* () {
      const { said, console } = heard()
      const files = yield* SandboxBuildFailed.said(Effect.succeed(['index.html'])).pipe(Effect.provideService(Console.Console, console))

      assert.deepStrictEqual(files, ['index.html'])
      assert.strictEqual(said.stderr, '')
    }),
  )
})
