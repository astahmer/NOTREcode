import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schedule } from 'effect'
import { Scratch } from '../src/scratch/instance.ts'
import { TrafficBudget } from '../src/traffic/budget.ts'
import { recordTraffic } from '../src/traffic/capture.ts'

/**
 * The S0 baseline gate (`plans/work/web-sync-engine.md`): a scratch instance is recorded the way
 * `verification/bench/web-traffic/budgets.json` names it, and every row of `judge.ts`'s verdict must be in budget, so a
 * new poll or a fatter catalog fails the suite instead of waiting for someone to diff two recordings by hand.
 */
const judgeRecording = Effect.fn('traffic budget record and judge')(function* (options: {
  readonly url: string
  readonly scenario: string
  readonly seconds: number
  readonly hostPanelClosed: boolean
  readonly out: string
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const recorded = yield* recordTraffic({
    url: options.url,
    seconds: options.seconds,
    threadTabs: 0,
    hostPanelClosed: options.hostPanelClosed,
    out: options.out,
  })
  const budgets = yield* TrafficBudget.decodeBudgets(yield* fs.readFileString(path.join(import.meta.dirname, '..', 'bench', 'web-traffic', 'budgets.json')))
  const summary = yield* TrafficBudget.decodeSummary(yield* fs.readFileString(path.join(recorded.out, 'summary.json')))

  return yield* TrafficBudget.judge({ budgets, scenario: options.scenario, summary })
})

describe('web traffic budget on a scratch instance', () => {
  it.live(
    'a 30 s cold boot and a 2 min idle with the Host panel closed stay within budgets.json',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-traffic-budget-' })
          const state = yield* Scratch.up({ evidence: undefined, readyTimeoutMs: 180_000, turns: undefined })
          yield* Effect.addFinalizer(() => Scratch.down({ dir: state.dir, dryRun: false }).pipe(Effect.ignore))
          // The dev server transforms every module on the first page load, which can outlast the recorder's 60 s page wait.
          yield* recordTraffic({ url: state.url, seconds: 5, threadTabs: 0, hostPanelClosed: true, out: path.join(root, 'warm') }).pipe(
            Effect.retry({ schedule: Schedule.recurs(1) }),
          )
          const cold = yield* judgeRecording({ url: state.url, scenario: 'cold', seconds: 30, hostPanelClosed: false, out: path.join(root, 'cold') })
          const idle = yield* judgeRecording({
            url: state.url,
            scenario: 'idle-2min',
            seconds: 120,
            hostPanelClosed: true,
            out: path.join(root, 'idle-2min'),
          })

          // One verdict for both: a red cold load must not hide what the idle tab sent.
          assert.isTrue(cold.passed && idle.passed, [cold, idle].map(judged => TrafficBudget.render(judged)).join('\n'))
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    600_000,
  )
})
