import { describe, it } from '@effect/vitest'
import { assert } from '@effect/vitest'
import { Effect } from 'effect'
import { runShardQueue } from '../queue.ts'

/**
 * A fleet that answers `busy` to every slot takes no run at all: the queue must stop asking and report the tasks
 * missing, instead of cooling a busy worker for its whole backoff, forever (2026-12-20: a system run queued 115
 * minutes behind landing gates that never freed a slot, and `--allow-local` never got its chance to run it here).
 *
 * `it.live`, not `it.effect`: the queue waits on real cooling instants, so it needs the live clock, and under the test
 * layer's clock the same code never reached the give-up branch.
 */
describe('a fleet with no free slot', () => {
  it.live(
    'stops after one idle stretch and leaves every task missing, instead of waiting forever',
    () =>
      Effect.gen(function* () {
        let attempts = 0
        const result = yield* runShardQueue<string>({
          workers: [{ workerId: 'gate-held', slots: 1 }],
          tasks: [
            { label: 'system', shard: { index: 1, total: 2 } },
            { label: 'system', shard: { index: 2, total: 2 } },
          ],
          busyBackoffMs: 5,
          busyGiveUpMs: 20,
          attempt: () =>
            Effect.sync(() => {
              attempts += 1
              return { _tag: 'busy' as const }
            }),
        })
        assert.deepStrictEqual(result.runs, [], 'nothing ran: every worker answered busy')
        assert.deepStrictEqual(
          result.missing.map(missing => missing.task.shard.index).sort(),
          [1, 2],
          'every task is reported missing, so the caller can run it here or refuse with a reason',
        )
        assert.isTrue(result.busyThroughout, 'the result says the fleet never had room, which is what the caller acts on')
        // Two tasks, each tried once per round until the stretch ends: a handful of knocks, then it stops.
        assert.isTrue(attempts <= 6, `the queue kept knocking on a permanently busy fleet: ${String(attempts)} attempts`)
      }),
    10_000,
  )
})
