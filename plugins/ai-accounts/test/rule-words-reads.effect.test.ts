import { assert, describe, it } from '@effect/vitest'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Stream } from 'effect'
import { RuleWords } from '../src/ui/rule-words.ts'

/**
 * 2026-12-19: a page sent `runtime.info` again while its first read was still in flight. The account rules read
 * `budgets.list` and `budgets.status` by id with no `readOnly`, which the transport client takes for writes: they drop
 * the page's requests in flight from sharing and mark every answer it remembers stale.
 */

/** Records the operation and options of every call by id; both budget reads answer empty. */
const recording = (asked: Array<string>): KernelClient['Service'] => ({
  participant: { id: 'local', kind: 'human' },
  invoke: operation => Effect.die(`no ${operation.id} in this test`),
  invokeById: (operation, input, options) =>
    Effect.sync(() => {
      asked.push(`${operation} ${JSON.stringify(input)} ${JSON.stringify(options)}`)
      return []
    }),
  stream: operation => Stream.die(`no ${operation.id} in this test`),
  generations: Stream.empty,
  status: Stream.empty,
  nextAttempt: Stream.empty,
  retryNow: Effect.void,
  protocol: Effect.succeed(2),
  backlog: Effect.succeed({ streams: 0, queued: 0 }),
})

describe('the account rules read', () => {
  it.effect('reads the budgets as reads, so the page’s other reads stay shared and fresh', () =>
    Effect.gen(function* () {
      const asked: Array<string> = []
      yield* RuleWords.read().pipe(Effect.provideService(KernelClient, recording(asked)))
      assert.deepStrictEqual(asked.toSorted(), ['budgets.list {} {"readOnly":true}', 'budgets.status {} {"readOnly":true}'])
    }),
  )
})
