import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch, withScript } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const count = (text: string, needle: string) => text.split(needle).length - 1

/**
 * QA 2026-12-12 #16: a terminal approval printed its ask twice (`[approval needed: …]`, then the prompt's own
 * `approval needed: …`), and `[run waitingApproval]` again after `y`, as if the run still waited.
 */
describe('a terminal approval', () => {
  live(
    'the REPL names the ask once, and y never brings back a waiting state',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const env = yield* withScript(dirs, [
          { text: ['Writing.'], toolCalls: [{ name: 'fs_write', params: { path: 'a.txt', content: 'hi' } }] },
          { text: ['Wrote it.'] },
        ])
        const repl = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['repl'], lines: ['write a file', 'y', '/exit'], env })
        assert.isTrue(repl.success, repl.output)
        assert.include(repl.output, 'Wrote it.')
        assert.strictEqual(count(repl.output, 'fs.write writes a.txt: +hi'), 1, repl.output)
        const afterAnswer = repl.output.slice(repl.output.indexOf('y, n, a'))
        assert.notInclude(afterAnswer, '[run waitingApproval]', repl.output)
      }),
    30_000,
  )
})
