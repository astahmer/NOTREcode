import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Console, Effect, FileSystem, Path } from 'effect'
import { TrafficBudget } from '../../src/traffic/budget.ts'

/**
 * `node verification/bench/web-traffic/judge.ts <cold|idle> <summary.json>`: judges a `scratch record` summary against
 * that scenario's row of `budgets.json` beside this file, prints every red row and the totals, exits 1 on any red row.
 */
const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const [scenario, summaryFile] = process.argv.slice(2)
  if (scenario === undefined || summaryFile === undefined) {
    yield* Console.error('usage: node verification/bench/web-traffic/judge.ts <cold|idle> <summary.json>')
    return 2
  }
  const budgets = yield* TrafficBudget.decodeBudgets(yield* fs.readFileString(path.join(import.meta.dirname, 'budgets.json')))
  const summary = yield* TrafficBudget.decodeSummary(yield* fs.readFileString(summaryFile))
  const verdict = yield* TrafficBudget.judge({ budgets, scenario, summary })
  yield* Console.log(TrafficBudget.render(verdict))

  return verdict.passed ? 0 : 1
})

NodeRuntime.runMain(
  program.pipe(
    Effect.tap(code =>
      Effect.sync(() => {
        process.exitCode = code
      }),
    ),
    Effect.provide(NodeServices.layer),
  ),
)
