import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { RunError } from './contracts.ts'

/**
 * The drain's hand-over, kept beside the plugin rather than in `contracts.ts`: a thin client imports the contract module
 * for the operations it calls, and the runs plugin chunk imports this one as a live binding, so an op defined there
 * lands in the thin TUI's bundle even though no thin client can call it. `plugins/runs/test/handover.test.ts` and
 * `notre serve`'s hand-off read it from here.
 */
export const runsHandover = defineOperation({
  id: 'runs.handover',
  kind: 'mutation',
  description:
    "Internal: every run this runtime drives finishes the step it is in, then stops at its next step with its lease released and its state unchanged, so the next server's runs.recover continues it at once. Answers the runs it drove. Runs only when a draining `notre serve` has handed its port over.",
  input: Schema.Struct({}),
  output: Schema.Struct({ runIds: Schema.Array(Schema.String) }),
  error: RunError,
})
