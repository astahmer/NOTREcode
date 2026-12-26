import type { Kernel } from '@notrecode/kernel/kernel-service'
import { ProposedChange } from '@notrecode/kernel/errors'
import { Context, type Effect, Schema } from 'effect'

/** One call, with its input as the operation takes it. */
export const ChangeStep = Schema.Struct({ operationId: Schema.String, input: Schema.Json })
export type ChangeStep = typeof ChangeStep.Type

/** A setting only a person changes that a yes lets be written once, to one value. */
export const ChangedSetting = Schema.Struct({
  key: Schema.String,
  /** What applied when the person was asked; `null`: nothing. */
  before: Schema.Json,
  /** What is saved; absent: the setting is taken away. */
  after: Schema.optional(Schema.Json),
  /** The query that answers `{ value }`: what applies now. */
  read: ChangeStep,
  /** The write itself. */
  write: ChangeStep,
})
export type ChangedSetting = typeof ChangedSetting.Type

/** What puts things back, and the query whose answer (its field `only`, when named) shows whether anything changed since. */
export const ChangeUndo = Schema.Struct({
  /** None: what the change replaces is not kept, so it cannot be put back from here. */
  steps: Schema.Array(ChangeStep),
  read: ChangeStep,
  only: Schema.optional(Schema.String),
  /** The one thread the change is in; absent: it holds beyond one thread. */
  onlyThread: Schema.optional(Schema.String),
})
export type ChangeUndo = typeof ChangeUndo.Type

/** `asked`: a person was asked, whatever they answered. `used`: they said yes and the change was made. */
const ChangeState = Schema.Literals(['asked', 'used', 'takenBack'])

export const ChangeRecord = Schema.Struct({
  id: Schema.String,
  state: ChangeState,
  operationId: Schema.String,
  change: ProposedChange,
  askedBy: Schema.Struct({ id: Schema.String, kind: Schema.String }),
  threadId: Schema.NullOr(Schema.String),
  askedAt: Schema.Int,
  approvedBy: Schema.NullOr(Schema.String),
  usedAt: Schema.NullOr(Schema.Int),
  takenBackAt: Schema.NullOr(Schema.Int),
  /** What it replaced was kept, so `takeBack` can put it back. */
  undoable: Schema.Boolean,
  /** The one thread the change is in; `null`: it holds beyond one thread. */
  onlyThread: Schema.NullOr(Schema.String),
})
export type ChangeRecord = typeof ChangeRecord.Type

/** A change that was not made: no person's yes covers it as it is now. */
export class ChangeNotApproved extends Schema.TaggedError<ChangeNotApproved>()('ChangeNotApproved', {
  id: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** What a guard asks a person for on behalf of an agent. */
export interface ChangeRequest {
  readonly operationId: string
  /** The decoded input, as the guard got it. */
  readonly input: unknown
  /** `stamp`: the state the guard read, without an id. */
  readonly change: ProposedChange
  readonly setting?: ChangedSetting | undefined
  readonly undo: ChangeUndo
}

export interface ApprovedChangesShape {
  /**
   * Keeps what a guard is about to ask a person for and answers the change to ask with: its stamp names the kept request,
   * so the yes covers that request alone. The same agent asking for the same change against the same state gets the same
   * request until it is used or a day old; afterwards it is another one, which needs a yes of its own.
   */
  readonly open: (request: ChangeRequest) => Effect.Effect<ProposedChange, ChangeNotApproved>
  /** The kept request the yes on this call covers; `undefined` when the call carries none (a person's own call). */
  readonly covered: Effect.Effect<string | undefined>
  /** Makes the kept request's setting change. It takes no value: what is saved is what the person was shown. */
  readonly save: (id: string) => Effect.Effect<void, ChangeNotApproved, Kernel>
  /**
   * Runs a change that is not a setting, once, under the yes for `id`. A change that fails uses the yes up too: the
   * failure says why, whether nothing or a part of it was changed, and that the agent has to ask again.
   */
  readonly once: <A, E, R>(id: string, change: Effect.Effect<A, E, R>) => Effect.Effect<A, ChangeNotApproved, R | Kernel>
  /** The changes a person allowed, newest first. */
  readonly list: Effect.Effect<ReadonlyArray<ChangeRecord>, ChangeNotApproved>
  /** Puts back what a used change replaced, as the caller and only when their sign-in may make those calls, unless something changed it since. */
  readonly takeBack: (id: string) => Effect.Effect<ChangeRecord, ChangeNotApproved, Kernel>
}

/** The changes agents asked a person for, and what a yes lets happen: one change, once. */
export class ApprovedChanges extends Context.Service<ApprovedChanges, ApprovedChangesShape>()('notrecode/runtime/ApprovedChanges') {}
