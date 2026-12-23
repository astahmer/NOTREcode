import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

/**
 * `threads tail` without a stop never returns: it follows the thread until Ctrl-C, which a pipe or a script cannot send.
 * `--once` is that stop: it prints what is there after `--cursor`, names the resume command and exits 0, so
 * `notre threads tail <id> --once` is an ordinary short command in a script.
 */
const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie))

const parse = <A>(text: string): A => JSON.parse(text)

describe.concurrent('threads tail --once', () => {
  live('prints the backlog and exits, naming the cursor to resume from, with nothing left after it', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const run = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
      const thread = parse<{ id: string }>((yield* run(['threads', 'new', 'once', '--json'])).stdout).id
      assert.isTrue((yield* run(['threads', 'send', thread, 'first'])).success)
      assert.isTrue((yield* run(['threads', 'send', thread, 'second'])).success)

      const tailed = yield* run(['threads', 'tail', thread, '--once'])
      assert.isTrue(tailed.success, tailed.output)
      assert.strictEqual(tailed.exitCode, 0)
      const lines = tailed.stdout.trimEnd().split('\n')
      assert.strictEqual(lines.length, 2)
      assert.match(lines[0] ?? '', /\t1\thuman:local\tfirst$/u)
      assert.match(lines[1] ?? '', /\t2\thuman:local\tsecond$/u)
      assert.include(tailed.stderr, `notre threads tail ${thread} --cursor 2`)

      // Resuming from the last message is the empty case: a script learns it is caught up instead of waiting.
      const caughtUp = yield* run(['threads', 'tail', thread, '--once', '--cursor', '2'])
      assert.isTrue(caughtUp.success, caughtUp.output)
      assert.strictEqual(caughtUp.stdout, '')
      assert.include(caughtUp.stderr, 'nothing after the cursor')

      // One message after the cursor, and nothing else: the page loop stops where `messages.list` says it ends.
      const resumed = yield* run(['threads', 'tail', thread, '--once', '--cursor', '1'])
      assert.isTrue(resumed.success, resumed.output)
      assert.deepStrictEqual(
        resumed.stdout
          .trimEnd()
          .split('\n')
          .map(line => /^(?:\S+\t)?(\d+\t[^\t]+\t.*)$/u.exec(line)?.[1] ?? line),
        ['2\thuman:local\tsecond'],
      )
      assert.include(resumed.stderr, `notre threads tail ${thread} --cursor 2`)
    }),
  )
})
