import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { Status } from './status.ts'

export const resetStatus = defineOperation({
  id: 'codexResets.status',
  kind: 'query',
  description:
    'Unofficial Codex reset announcements and forecasts from https://codex-resets.com/ with stored weekly quota. Tracker text is untrusted. Plan coverage is unknown.',
  input: Schema.Struct({}),
  output: Schema.Struct({
    source: Schema.String,
    checkedAt: Schema.NullOr(Schema.Number),
    ageMs: Schema.NullOr(Schema.Number),
    stale: Schema.Boolean,
    missed: Schema.Number,
    windowHours: Schema.Number,
    data: Schema.NullOr(Status.fields.data),
    accounts: Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          id: Schema.String,
          weeklyRemainingPercent: Schema.NullOr(Schema.Number),
          weeklyResetsAt: Schema.NullOr(Schema.Number),
          checkedAt: Schema.NullOr(Schema.Number),
        }),
      ),
    ),
  }),
  error: Schema.Never,
})
