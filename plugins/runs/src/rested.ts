import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { RunSummary } from './contracts.ts'

/**
 * A run the engine continued by itself came to rest. Whoever follows runs observes the operation that moved one
 * (`runs.start`, `runs.approve`, …); a timer, an event, a finished child run or a taken-back run has no such call, so
 * the engine makes this one. Kept out of `contracts.ts` for the reason `@notrecode/runtime-contracts/run-handover` gives.
 */
export const runsRested = defineOperation({
  id: 'runs.rested',
  kind: 'mutation',
  description:
    'Internal: the runs plugin calls it when a run it continued by itself (a timer, an event, a finished child run, a run taken back from a process that ended) waits again or ended, so a plugin that follows runs hears of it. Changes nothing itself. Runs only when the runs plugin calls it.',
  seam: true,
  input: Schema.Struct({ run: RunSummary }),
  output: Schema.Struct({}),
})
