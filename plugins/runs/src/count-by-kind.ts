import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { RunError } from './contracts.ts'

/** How many runs a thread keeps, by kind: `runs.list` stops at 1,000 rows. Kept out of `contracts.ts` for the reason `handover.ts` gives. */
export const runsCountByKind = defineOperation({
  id: 'runs.countByKind',
  kind: 'query',
  description:
    'Internal: how many runs one thread keeps, by run kind, whatever their state. Read by plugins that show a count, such as the turns of `usage.thread`. Read-only.',
  input: Schema.Struct({ threadId: Schema.String }),
  output: Schema.Array(Schema.Struct({ kind: Schema.String, runs: Schema.Int })),
  error: RunError,
})
