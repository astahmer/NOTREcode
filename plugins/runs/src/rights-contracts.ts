import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * What agents may do because a person said yes: the changes to agents' rights a person allowed (`ApprovedChanges`), and
 * the "Allow for this thread" answers that still hold (`approval_grants`).
 */

const InThread = Schema.NullOr(Schema.Struct({ id: Schema.String, title: Schema.NullOr(Schema.String) })).annotate({
  description: 'The thread it was asked in; its title is null when the caller cannot read it.',
})

export const AllowedChange = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  rows: Schema.Array(Schema.Struct({ label: Schema.String, now: Schema.String, after: Schema.String })).annotate({
    description: 'What held before the change (`now`) and what it set (`after`).',
  }),
  askedBy: Schema.String,
  approvedBy: Schema.String,
  at: Schema.Int,
  takenBackAt: Schema.NullOr(Schema.Int),
  canTakeBack: Schema.Boolean.annotate({ description: 'False once taken back, or when what it replaced was not kept.' }),
  thread: InThread,
  onlyThread: Schema.NullOr(Schema.String).annotate({ description: 'The one thread the change is in; null when it holds beyond one thread.' }),
})
export type AllowedChange = typeof AllowedChange.Type

export const StandingAnswer = Schema.Struct({
  id: Schema.String,
  call: Schema.String.annotate({ description: 'The operation or tool that runs without asking.' }),
  agent: Schema.NullOr(Schema.String),
  approvedBy: Schema.String,
  at: Schema.Int,
  thread: InThread,
})
export type StandingAnswer = typeof StandingAnswer.Type

export class RightsFailure extends Schema.TaggedError<RightsFailure>()('RightsFailure', { message: Schema.String, hint: Schema.String }) {}

export const approvalsAllowed = defineOperation({
  id: 'approvals.allowed',
  kind: 'query',
  exposure: ['default'],
  callsOthersById: ['threads.titles'],
  description:
    'List what a person allowed agents: the changes to agents’ rights that were made after a yes, newest first, and the “Allow for this thread” answers that still hold, as far as the caller may read their threads. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({ changes: Schema.Array(AllowedChange), standing: Schema.Array(StandingAnswer) }),
  error: RightsFailure,
})

export const approvalsTakeBack = defineOperation({
  id: 'approvals.takeBack',
  kind: 'mutation',
  exposure: ['ui'],
  personOnly: {
    step: 'take it back in the Rights and changes panel',
    undo: 'grant the approval again in the Rights and changes panel',
  },
  description:
    'Take back one thing a person allowed, by its id from approvals.allowed: a change is reverted to what it replaced, unless something changed it since; an “Allow for this thread” answer stops holding, so the next call asks again. Runs only when the person asked, and only a person who could make the change themselves takes it back.',
  input: Schema.Struct({ id: Schema.String.check(Schema.isMinLength(1)).annotate({ description: 'The id `approvals.allowed` lists.' }) }),
  output: Schema.Struct({ takenBack: Schema.Literals(['change', 'answer']), title: Schema.String }),
  error: RightsFailure,
})

export const rightsOperations = [approvalsAllowed, approvalsTakeBack] as const
