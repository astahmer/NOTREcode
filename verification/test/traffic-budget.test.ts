import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { TrafficBudget } from '../src/traffic/budget.ts'

/** The committed `budgets.json`, decoded as the judge decodes it: the test holds the real file, not a copy. */
const committedBudgets = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const text = yield* fs.readFileString(path.join(import.meta.dirname, '..', 'bench', 'web-traffic', 'budgets.json'))

  return yield* TrafficBudget.decodeBudgets(text)
}).pipe(Effect.provide(NodeServices.layer))

/** A `summary.json` as the recorder writes it, with only the operations this case needs. */
const summaryJson = (operations: ReadonlyArray<{ readonly operation: string; readonly calls: number; readonly receivedBytes: number }>) =>
  JSON.stringify({ windowSeconds: 300, frames: { sent: 0 }, operations: operations.map(operation => ({ ...operation, duplicates: 0 })) })

const judged = (scenario: string, summary: string) =>
  Effect.gen(function* () {
    const budgets = yield* committedBudgets

    return yield* TrafficBudget.judge({ budgets, scenario, summary: yield* TrafficBudget.decodeSummary(summary) })
  })

const ceilingOf = (scenario: string, operation: string) =>
  Effect.gen(function* () {
    const budgets = yield* committedBudgets
    const ceiling = budgets[scenario]?.operations[operation]
    if (ceiling === undefined) return yield* Effect.die(`budgets.json has no ${scenario} ceiling for ${operation}`)

    return ceiling
  })

describe('web-traffic budget judge', () => {
  it.effect('passes an idle summary whose operation sits exactly at its ceiling', () =>
    Effect.gen(function* () {
      const ceiling = yield* ceilingOf('idle', 'config.get')
      const verdict = yield* judged('idle', summaryJson([{ operation: 'config.get', ...ceiling }]))
      assert.isTrue(verdict.passed, TrafficBudget.render(verdict))
      assert.deepStrictEqual(verdict.red, [])
    }),
  )

  it.effect('fails an idle summary one call over a listed ceiling, and an unlisted poll over the default', () =>
    Effect.gen(function* () {
      const ceiling = yield* ceilingOf('idle', 'config.get')
      const verdict = yield* judged(
        'idle',
        summaryJson([
          { operation: 'config.get', calls: ceiling.calls + 1, receivedBytes: ceiling.receivedBytes },
          { operation: 'never.seen', calls: 40, receivedBytes: 100 },
        ]),
      )
      assert.isFalse(verdict.passed)
      assert.deepStrictEqual(
        verdict.red.map(row => `${row.subject} ${row.measure}`),
        ['config.get calls', 'never.seen calls'],
      )
      assert.include(TrafficBudget.render(verdict), `RED  config.get calls ${ceiling.calls + 1} / ${ceiling.calls}`)
    }),
  )

  it.effect('fails the idle total one call past its ceiling even when every operation is under its own ceiling', () =>
    Effect.gen(function* () {
      const ceiling = (yield* committedBudgets).idle?.totals.calls ?? 0
      const operations = Array.from({ length: ceiling + 1 }, (_, index) => ({ operation: `poll.${index}`, calls: 1, receivedBytes: 10 }))
      const verdict = yield* judged('idle', summaryJson(operations))
      assert.deepStrictEqual(
        verdict.red.map(row => `${row.subject} ${row.measure} ${row.measured} / ${row.ceiling}`),
        [`total calls ${ceiling + 1} / ${ceiling}`],
      )
    }),
  )

  it.effect('fails a scenario budgets.json does not name instead of passing it', () =>
    Effect.gen(function* () {
      const failure = yield* Effect.flip(judged('reload', summaryJson([])))
      assert.include(failure.message, 'no budget for scenario "reload"')
    }),
  )
})
