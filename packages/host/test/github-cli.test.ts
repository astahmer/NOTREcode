import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber } from 'effect'
import { TestClock } from 'effect/testing'
import { GithubCliFailed, makeGithubGh, withoutCredentials } from '../src/github-cli.ts'

/**
 * A real program answers each call: the test's own Node binary runs a short script that prints or fails by its first
 * argument (`node -e <script> <verb> …`). No mock, and no `gh` on the machine is needed.
 */
const script = `
const [verb] = process.argv.slice(1)
if (verb === 'fail') {
  process.stderr.write('denied for gho_FAKEFAKEFAKE000 at https://user:secret@example.test/repo\\n')
  process.exit(3)
}
process.stdout.write('ok ' + process.argv.slice(1).join(' '))
`

const runner = makeGithubGh().pipe(Effect.provide(NodeServices.layer))

describe('the shared gh runner', () => {
  it.effect('prints the call’s stdout after the prefix and the call’s arguments', () =>
    Effect.gen(function* () {
      const gh = yield* runner
      const out = yield* gh({ command: process.execPath, prefix: ['-e', script], args: ['pr', 'view', '7'] })
      assert.strictEqual(out, 'ok pr view 7')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('fails with Exited, its code, and a message that carries no credentials', () =>
    Effect.gen(function* () {
      const gh = yield* runner
      const failure = yield* Effect.flip(gh({ command: process.execPath, prefix: ['-e', script], args: ['fail', 'now'] }))
      assert.instanceOf(failure, GithubCliFailed)
      assert.strictEqual(failure.reason, 'Exited')
      assert.strictEqual(failure.exitCode, 3)
      assert.strictEqual(failure.verb, 'fail now')
      assert.strictEqual(failure.message, 'gh fail now exited 3: denied for [token] at https://example.test/repo')
      assert.strictEqual(failure.detail, 'denied for [token] at https://example.test/repo')
      assert.strictEqual(
        failure.hint,
        'Run `gh auth status`: it must show a signed-in account with access to the repository. Then run the same gh command in a terminal to see what GitHub says.',
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('fails with CouldNotStart when the executable does not exist', () =>
    Effect.gen(function* () {
      const gh = yield* runner
      const failure = yield* Effect.flip(gh({ command: '/nonexistent/notrecode-gh-for-test', args: ['issue', 'list'] }))
      assert.strictEqual(failure.reason, 'CouldNotStart')
      assert.isUndefined(failure.exitCode)
      assert.strictEqual(failure.command, '/nonexistent/notrecode-gh-for-test')
      assert.isTrue(failure.message.startsWith('/nonexistent/notrecode-gh-for-test could not start: '))
      assert.strictEqual(failure.hint, 'Install the GitHub CLI (https://cli.github.com), then run `gh auth login`.')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  // The 60 s budget runs on the test clock, so the test advances it instead of waiting. The child is started by the
  // call; nothing is asserted about it afterwards, because the test has no signal that it has started before the clock
  // moves (only a poll for its pid would show it), and a poll is not allowed here.
  it.effect('fails with DidNotFinish once the 60 s budget has passed, with its message and hint', () =>
    Effect.gen(function* () {
      const gh = yield* runner
      const call = yield* Effect.flip(gh({ command: process.execPath, prefix: ['-e', 'setTimeout(() => {}, 1e9)'], args: ['pr', 'view'] })).pipe(
        Effect.forkChild,
      )
      yield* TestClock.adjust('61 seconds')
      const failure = yield* Fiber.join(call)
      assert.strictEqual(failure.reason, 'DidNotFinish')
      assert.isUndefined(failure.exitCode)
      assert.strictEqual(failure.message, 'gh pr view did not finish within 60 s')
      assert.strictEqual(failure.hint, 'Check the network and `gh auth status`, then retry.')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('keeps a character split across two stdout chunks whole, even with stderr text in between and calls at once', () =>
    Effect.gen(function* () {
      // The euro sign is three bytes; stdout writes its first byte, then a stderr line (2 bytes of `é`), then the rest. A
      // decoder shared by the two streams, or by two calls, would carry the pending byte into the other text.
      const split = `
const [mode, tag] = process.argv.slice(1)
process.stdout.write(Buffer.from([0xe2]))
process.stderr.write('é ' + tag + '\\n')
process.stdout.write(Buffer.from([0x82, 0xac]))
process.stdout.write(' ' + tag + '\\n')
if (mode === 'fail') process.exit(3)
`
      const gh = yield* runner
      const tags = ['a', 'b', 'c', 'd', 'e', 'f']
      const outs = yield* Effect.all(
        tags.map(tag => gh({ command: process.execPath, prefix: ['-e', split], args: ['ok', tag] })),
        { concurrency: 'unbounded' },
      )
      assert.deepStrictEqual(
        outs,
        tags.map(tag => `€ ${tag}\n`),
      )
      const fails = yield* Effect.all(
        tags.map(tag => Effect.flip(gh({ command: process.execPath, prefix: ['-e', split], args: ['fail', tag] }))),
        { concurrency: 'unbounded' },
      )
      assert.deepStrictEqual(
        fails.map(failure => failure.detail),
        tags.map(tag => `é ${tag}`),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it('takes tokens and the user part of an address out of a program’s words', () => {
    assert.strictEqual(withoutCredentials('token gho_abc123 and github_pat_XYZ'), 'token [token] and [token]')
    assert.strictEqual(withoutCredentials('authorization: bearer abc.def'), 'authorization: bearer [token]')
    assert.strictEqual(withoutCredentials('clone https://user:pw@host.test/o/n.git'), 'clone https://host.test/o/n.git')
  })
})
