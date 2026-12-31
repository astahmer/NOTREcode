import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { BlockPhase, CompositionDocument, CompositionFormatError, ContributionRule, ScopeRefSchema } from './format.ts'

export class CompositionsFailure extends Schema.TaggedError<CompositionsFailure>()('CompositionsFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const Errors = Schema.Union([CompositionsFailure, CompositionFormatError])

/** One change `operations.configure` applies: a rule on a contribution (fields as in a composition), or an operation's options. */
export const ConfigureChange = Schema.Struct({
  contribution: Schema.optionalKey(ContributionRule.fields.contribution),
  operation: Schema.optionalKey(Schema.NonEmptyString),
  enabled: Schema.optionalKey(Schema.Boolean),
  reason: Schema.optionalKey(Schema.String),
  band: ContributionRule.fields.band,
  before: ContributionRule.fields.before,
  after: ContributionRule.fields.after,
  strength: ContributionRule.fields.strength,
  overrides: ContributionRule.fields.overrides,
  scope: Schema.optionalKey(Schema.NullOr(ScopeRefSchema)),
  options: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  /** Removes the rule (or the operation's options) instead of setting fields. */
  reset: Schema.optionalKey(Schema.Boolean),
}).check(
  Schema.makeFilter(change => change.contribution !== undefined || change.operation !== undefined || 'a change names a contribution, an operation, or both'),
)
export type ConfigureChange = typeof ConfigureChange.Type

/** A plan as `operations.explain` reports it, reduced to what a review compares. */
export const PlanSummary = Schema.Struct({
  winner: Schema.String,
  steps: Schema.Array(
    Schema.Struct({ contribution: Schema.String, phase: Schema.String, band: Schema.optionalKey(Schema.String), placedBy: Schema.Array(Schema.String) }),
  ),
  skipped: Schema.Array(Schema.Struct({ contribution: Schema.String, why: Schema.String })),
})
export type PlanSummary = typeof PlanSummary.Type

export const OperationPreview = Schema.Struct({ operation: Schema.String, before: PlanSummary, after: PlanSummary })
export type OperationPreview = typeof OperationPreview.Type

export const DiffEntry = Schema.Struct({ path: Schema.String, before: Schema.Json, after: Schema.Json })

const Provenanced = Schema.Struct({ value: Schema.Json, source: Schema.String })

const configureDescription =
  'Configures how operations compose, as data: enable or disable a contribution, move it (band, before, after), change an implementation’s strength, overrides or scope, or set an operation’s options. Every change is validated against the live registry, saved as a new composition version and applied as one make-before-break generation (a rejected one keeps the previous composition and fails with why). Returns each touched operation’s plan before and after. `dryRun: true` only previews. An agent’s call asks a person first; to suggest a change for later review use compositions.propose. Runs only when the person asked.'

export const operationsConfigure = defineOperation({
  id: 'operations.configure',
  kind: 'mutation',
  description: configureDescription,
  input: Schema.Struct({
    changes: Schema.Array(ConfigureChange).check(Schema.isMinLength(1)),
    message: Schema.optionalKey(Schema.String),
    dryRun: Schema.optionalKey(Schema.Boolean),
  }),
  output: Schema.Struct({
    version: Schema.NullOr(Schema.Int),
    generation: Schema.NullOr(Schema.Int),
    document: CompositionDocument,
    operations: Schema.Array(OperationPreview),
    changes: Schema.Array(DiffEntry),
  }),
  error: Errors,
})

export const operationsOptions = defineOperation({
  id: 'operations.options',
  kind: 'query',
  description:
    'The options the active composition sets for one operation, each with the composition layer that set it. Contributions read their settings here.',
  input: Schema.Struct({ operation: Schema.NonEmptyString }),
  output: Schema.Struct({ operation: Schema.String, options: Schema.Record(Schema.String, Provenanced) }),
})

const CompositionSourceSchema = Schema.Struct({
  label: Schema.String,
  kind: Schema.Literals(['store', 'file']),
  scope: Schema.Literals(['installation', 'project']),
  loaded: Schema.Boolean,
  why: Schema.optionalKey(Schema.String),
})

export const compositionsResolve = defineOperation({
  id: 'compositions.resolve',
  kind: 'query',
  description:
    'The active composition: every layer read (the stored version, installation files under <home>/compositions, the trusted project’s .notrecode/compositions) with whether it loaded, and every resolved rule, option and block with the layer that set each value.',
  input: Schema.Struct({}),
  output: Schema.Struct({
    version: Schema.NullOr(Schema.Int),
    identity: Schema.String,
    sources: Schema.Array(CompositionSourceSchema),
    rules: Schema.Array(
      Schema.Struct({ contribution: Schema.String, operation: Schema.NullOr(Schema.String), fields: Schema.Record(Schema.String, Provenanced) }),
    ),
    options: Schema.Record(Schema.String, Schema.Record(Schema.String, Provenanced)),
    uses: Schema.Array(Schema.Struct({ name: Schema.String, block: Schema.String, operation: Schema.String, phase: Schema.String, source: Schema.String })),
    warnings: Schema.Array(Schema.String),
  }),
  error: Errors,
})

const VersionRow = Schema.Struct({ version: Schema.Int, author: Schema.String, message: Schema.String, createdAt: Schema.Number, rules: Schema.Int })

export const compositionsHistory = defineOperation({
  id: 'compositions.history',
  kind: 'query',
  description:
    'Stored composition versions, newest first, with who saved each and why. Two versions compare with `compositions.diff` and one restores with `compositions.rollback`.',
  input: Schema.Struct({ limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))) }),
  output: Schema.Struct({ active: Schema.NullOr(Schema.Int), versions: Schema.Array(VersionRow) }),
  error: Errors,
})

export const compositionsGet = defineOperation({
  id: 'compositions.get',
  kind: 'query',
  description: 'One stored composition version as its document (`at`; the active one when omitted).',
  input: Schema.Struct({ at: Schema.optionalKey(Schema.Int) }),
  output: Schema.Struct({
    version: Schema.NullOr(Schema.Int),
    author: Schema.String,
    message: Schema.String,
    createdAt: Schema.Number,
    document: CompositionDocument,
  }),
  error: Errors,
})

export const compositionsDiff = defineOperation({
  id: 'compositions.diff',
  kind: 'query',
  description: 'Field-level differences between two stored versions (`from` 0 is the empty composition; `to` defaults to the active one).',
  input: Schema.Struct({ from: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)), to: Schema.optionalKey(Schema.Int) }),
  output: Schema.Struct({ from: Schema.Int, to: Schema.Int, changes: Schema.Array(DiffEntry) }),
  error: Errors,
})

export const compositionsRollback = defineOperation({
  id: 'compositions.rollback',
  kind: 'mutation',
  description:
    'Restores a stored composition version (`to`; 0 is the empty composition) as a new version (history is append-only) and applies it as one make-before-break generation. Changes which code runs: requires confirm: true. Runs only when the person asked.',
  input: Schema.Struct({ to: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)), confirm: Schema.Literal(true) }),
  output: Schema.Struct({ version: Schema.Int, restored: Schema.Int, generation: Schema.NullOr(Schema.Int), changes: Schema.Array(DiffEntry) }),
  error: Errors,
})

const ProposalStatus = Schema.Literals(['pending', 'approved', 'rejected'])

export const Proposal = Schema.Struct({
  id: Schema.String,
  status: ProposalStatus,
  reason: Schema.String,
  author: Schema.String,
  createdAt: Schema.Number,
  baseVersion: Schema.NullOr(Schema.Int),
  changes: Schema.optionalKey(Schema.Array(ConfigureChange)),
  document: Schema.optionalKey(CompositionDocument),
  preview: Schema.Array(OperationPreview),
  diff: Schema.Array(DiffEntry),
  decidedBy: Schema.optionalKey(Schema.String),
  decidedAt: Schema.optionalKey(Schema.Number),
  decision: Schema.optionalKey(Schema.String),
  appliedVersion: Schema.optionalKey(Schema.Int),
})
export type Proposal = typeof Proposal.Type

export const compositionsPropose = defineOperation({
  id: 'compositions.propose',
  kind: 'mutation',
  description:
    'Proposes a composition change for a person to review: `changes` (as operations.configure takes them) or a whole `document`, with the `reason`. It is validated against the live registry and stored as pending with each touched operation’s plan before and after (operations.explain); nothing applies until a person runs compositions.approve. Agents use this instead of operations.configure. Runs only when the person asked.',
  input: Schema.Struct({
    reason: Schema.NonEmptyString,
    changes: Schema.optionalKey(Schema.Array(ConfigureChange).check(Schema.isMinLength(1))),
    document: Schema.optionalKey(CompositionDocument),
  }).check(Schema.makeFilter(input => (input.changes === undefined) !== (input.document === undefined) || 'give either changes or a document')),
  output: Proposal,
  error: Errors,
})

export const compositionsProposals = defineOperation({
  id: 'compositions.proposals',
  kind: 'query',
  description: 'Composition proposals, newest first (all, or one status), each with its before/after plans and field changes.',
  input: Schema.Struct({ status: Schema.optionalKey(ProposalStatus) }),
  output: Schema.Struct({ proposals: Schema.Array(Proposal) }),
  error: Errors,
})

export const compositionsApprove = defineOperation({
  id: 'compositions.approve',
  kind: 'mutation',
  personOnly: 'run `notre compositions approve <id>`',
  approval: true,
  description:
    'Approves a pending composition proposal: re-validates it against the current registry, saves it as a new version and applies it. Only a person may approve; requires confirm: true. Runs only when the person asked.',
  input: Schema.Struct({ id: Schema.NonEmptyString, confirm: Schema.Literal(true) }),
  output: Schema.Struct({ proposal: Proposal, version: Schema.Int, generation: Schema.NullOr(Schema.Int) }),
  error: Errors,
})

export const compositionsReject = defineOperation({
  id: 'compositions.reject',
  kind: 'mutation',
  description: 'Rejects a pending composition proposal with an optional reason; nothing applies. Only a person may reject. Runs only when the person asked.',
  input: Schema.Struct({ id: Schema.NonEmptyString, reason: Schema.optionalKey(Schema.String) }),
  output: Proposal,
  error: Errors,
})

export const compositionsBlocks = defineOperation({
  id: 'compositions.blocks',
  kind: 'query',
  description: 'Building blocks plugins offer to compositions (`use` entries): id, what it does, the phases it fits and the JSON Schema of its parameters.',
  input: Schema.Struct({}),
  output: Schema.Struct({
    blocks: Schema.Array(Schema.Struct({ id: Schema.String, description: Schema.String, phases: Schema.Array(BlockPhase), params: Schema.Json })),
  }),
})

export const operations = [
  operationsConfigure,
  operationsOptions,
  compositionsResolve,
  compositionsHistory,
  compositionsGet,
  compositionsDiff,
  compositionsRollback,
  compositionsPropose,
  compositionsProposals,
  compositionsApprove,
  compositionsReject,
  compositionsBlocks,
] as const
