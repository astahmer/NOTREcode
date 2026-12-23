import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { scratch } from '@notrecode/cli-testing/scratch'
import { parityRecorder } from './parity.ts'
import { seed, type Seeded } from './remote-b8a.fixtures.ts'

/**
 * Batch B8a of the remote-command plan (VISION §10.5): the trust, review comment, inbox, mcp add, memory note, sessions
 * enable and wake commands. Each one keeps its hand-written rendering (a terminal prompt, a `file:line` positional, a
 * `-- <argv…>` grammar, a default scope) and gains `--remote` / `--remote-url` through `withCaller`. Two recordings: the
 * transcript the commands printed before the migration (`NOTRECODE_RENDER_BASELINE=1`, under `artifacts/render-parity/`),
 * and the same command run locally and with `--remote-url` against one `notre serve`.
 */

/**
 * The cases whose baseline was recorded from the hand-written commands before they learned `--remote`, in the order that
 * leaves each one the state it expects (`inbox read` consumes the seeded row, `trust` grants once, `mcp add` stores one).
 */
const cases = (seeded: Seeded): ReadonlyArray<{ readonly name: string; readonly args: ReadonlyArray<string> }> => [
  { name: 'b8a-trust', args: ['trust', '--yes'] },
  { name: 'b8a-review-comment', args: ['review', 'comment', seeded.review, 'greeting.txt:1', 'Capitalize it'] },
  // The `file:line` positional is parsed here, so a missing review reaches the operation and fails the same way.
  { name: 'b8a-review-comment-missing', args: ['review', 'comment', 'no-such-review', 'greeting.txt:1', 'Parity'] },
  { name: 'b8a-inbox', args: ['inbox'] },
  { name: 'b8a-inbox-all', args: ['inbox', '--status', 'all'] },
  { name: 'b8a-inbox-read', args: ['inbox', 'read', seeded.inboxId] },
  { name: 'b8a-inbox-read-all', args: ['inbox', 'read-all'] },
  { name: 'b8a-mcp-add', args: ['mcp', 'add', 'offline', '--url', 'http://127.0.0.1:9/mcp'] },
  { name: 'b8a-mcp-add-missing', args: ['mcp', 'add', 'nothing'] },
  { name: 'b8a-memory-note', args: ['memory', 'note', 'parity note for the remote batch', '--tags', 'render,parity'] },
  { name: 'b8a-sessions-enable', args: ['sessions', 'enable', 'claude'] },
  { name: 'b8a-sessions-off', args: ['sessions', 'enable', 'claude', '--off'] },
  { name: 'b8a-wake', args: ['wake', seeded.thread, 'on', 'timer', '30m', '--message', 'Check the deploy.'] },
]

describe('B8a keeps its hand-written output', () => {
  it.live(
    'every recorded baseline still prints',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const seeded = yield* seed(dirs)
        const parity = yield* parityRecorder(dirs)
        for (const each of cases(seeded)) yield* parity.check(each.name, each.args)
        assert.deepStrictEqual(parity.mismatches, [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // About fourteen in-process boots of the full CLI profile and a scripted gated turn: over 2 s at load 30.
    120_000,
  )
})
