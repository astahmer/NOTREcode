import { OperationDenied } from '@notrecode/kernel/errors'
import { ConfirmOptIn, defineOperation } from '@notrecode/kernel/operation'
import { Effect, Schema } from 'effect'

/** What the steward watches and what it may do: plain data, so it is exported, diffed and edited like any setting. */
export const StewardConfig = Schema.Struct({
  repo: Schema.String.check(Schema.isPattern(/^[\w.-]+\/[\w.-]+$/)).annotate({ description: 'owner/name' }),
  number: Schema.Int.check(Schema.isGreaterThan(0)),
  threadId: Schema.NonEmptyString.annotate({ description: 'The thread whose agent works on the pull request: woken with the review or CI context.' }),
  wakeOnReview: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Wake the agent on new review comments or requested changes. Default true.',
    default: true,
  }),
  wakeOnChecks: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Wake the agent when CI checks start failing. Default true.', default: true }),
  keepBranchUpdated: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Run `gh pr update-branch` when the pull request falls behind its base. Default true.',
    default: true,
  }),
  every: Schema.optionalKey(Schema.String).annotate({ description: 'How often the github.pr trigger polls (`2m`). Default from the plugin config, else 2m.' }),
  webhookSecret: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^secret:[\w.-]+$/))).annotate({
    description: 'secret:ALIAS of a GitHub webhook secret: also adds a webhook trigger (POST /hooks/<id>) so pushes and reviews arrive at once.',
  }),
  agent: Schema.optionalKey(Schema.String).annotate({ description: 'The agent to wake; default the thread’s last agent.' }),
  gh: Schema.optionalKey(Schema.String).annotate({
    description: 'The gh executable, authenticated with `gh auth login`. Default from the plugin config, else `gh`.',
  }),
})
export type StewardConfig = typeof StewardConfig.Type

const ChecksState = Schema.Literals(['none', 'pending', 'passing', 'failing'])

/** The PR as the steward last saw it. */
export const PrState = Schema.Struct({
  state: Schema.String,
  title: Schema.String,
  url: Schema.NullOr(Schema.String),
  review: Schema.NullOr(Schema.String),
  mergeState: Schema.NullOr(Schema.String),
  head: Schema.NullOr(Schema.String),
  checks: ChecksState,
  failingChecks: Schema.Array(Schema.String),
  feedback: Schema.Number,
})
export type PrState = typeof PrState.Type

const StewardActionKind = Schema.Literals(['watched', 'woke-agent', 'updated-branch', 'stopped', 'merged', 'merge-refused', 'error'])

export const StewardAction = Schema.Struct({ at: Schema.Number, kind: StewardActionKind, detail: Schema.String })
export type StewardAction = typeof StewardAction.Type

export const StewardPhase = Schema.Literals(['watching', 'stopped', 'merged', 'closed'])

/** One more repository's PR to steward in the same call, for a project that spans several repositories. */
export const PrTarget = Schema.Struct({
  repo: Schema.String.check(Schema.isPattern(/^[\w.-]+\/[\w.-]+$/)).annotate({ description: 'owner/name' }),
  number: Schema.Int.check(Schema.isGreaterThan(0)),
})
export type PrTarget = typeof PrTarget.Type

/** A steward started by the same call, summarized: the one action's other repositories. */
const StewardSummary = Schema.Struct({
  id: Schema.String,
  repo: Schema.String,
  number: Schema.Int,
  phase: StewardPhase,
  summary: Schema.String,
})
type StewardSummary = typeof StewardSummary.Type

export const StewardStatus = Schema.Struct({
  id: Schema.String,
  config: StewardConfig,
  phase: StewardPhase,
  pr: Schema.NullOr(PrState),
  /** One line a person or an agent reads first. */
  summary: Schema.String,
  triggerIds: Schema.Array(Schema.String),
  lastCheckedAt: Schema.NullOr(Schema.Number),
  /** Newest first, at most 20. */
  actions: Schema.Array(StewardAction),
  /** On `prSteward.watch`: the other repositories' stewards the same call started or resumed. */
  also: Schema.optionalKey(Schema.Array(StewardSummary)),
})
export type StewardStatus = typeof StewardStatus.Type

export class StewardNotFound extends Schema.TaggedError<StewardNotFound>()('StewardNotFound', {
  id: Schema.String,
  message: Schema.String,
  hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('List stewards with prSteward.list, or start one with prSteward.watch.'))),
}) {}

export class GhFailed extends Schema.TaggedError<GhFailed>()('GhFailed', {
  command: Schema.String,
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(Effect.succeed('Install gh and run `gh auth login` (or set `gh` in the steward config), then prSteward.check again.')),
  ),
}) {}

export class MergeRefused extends Schema.TaggedError<MergeRefused>()('MergeRefused', {
  id: Schema.String,
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(
      Effect.succeed('A person merges: run `notre pr-steward merge <id> --approved` yourself once the pull request is open and green.'),
    ),
  ),
}) {}

export class StewardStorageFailed extends Schema.TaggedError<StewardStorageFailed>()('StewardStorageFailed', {
  message: Schema.String,
  hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('Check that the NOTREcode database under NOTRECODE_HOME is writable.'))),
}) {}

const StewardError = Schema.Union([StewardNotFound, GhFailed, StewardStorageFailed])
const Id = Schema.Struct({ id: Schema.NonEmptyString.annotate({ description: 'The steward id, `owner/name#number`.' }) })

export const prStewardWatch = defineOperation({
  id: 'prSteward.watch',
  kind: 'mutation',
  asksAs: 'follows a pull request and keeps its branch updated',
  description:
    'Starts stewarding a GitHub pull request for a thread: a github.pr trigger (and a webhook trigger with `webhookSecret`) checks it; on new review feedback or failing CI it wakes the thread’s agent with the context, keeps the branch updated, and summarizes the status. `also` starts a steward for each more repository’s pull request in the same call, so a project that spans repositories is watched in one action. It never merges: prSteward.merge is a person’s call. Idempotent per pull request; watching again resumes a stopped steward. Runs only when the person asked.',
  input: Schema.Struct({
    ...StewardConfig.fields,
    /** More repositories of the same project: one steward each, under the same thread and options. */
    also: Schema.optionalKey(Schema.Array(PrTarget).check(Schema.isMaxLength(20))),
  }),
  output: StewardStatus,
  error: StewardError,
})

export const prStewardCheck = defineOperation({
  id: 'prSteward.check',
  kind: 'mutation',
  description:
    'Reads the pull request now (gh pr view) and acts on what changed since the last check: wakes the agent, updates the branch, stops once merged or closed. The steward’s triggers call it; call it to check without waiting. Runs only when the person or a trigger asked.',
  input: Schema.Struct({
    ...Id.fields,
    threadId: Schema.optionalKey(Schema.NonEmptyString).annotate({
      description: 'The thread the steward wakes, when the caller names it: any other one is refused. The steward’s triggers name it.',
    }),
  }),
  output: StewardStatus,
  error: StewardError,
})

export const prStewardStatus = defineOperation({
  id: 'prSteward.status',
  kind: 'query',
  description: 'One steward: its config, the pull request as last seen (review, checks, failing checks, behind base), a one-line summary and recent actions.',
  input: Id,
  output: StewardStatus,
  error: StewardError,
})

export const prStewardList = defineOperation({
  id: 'prSteward.list',
  kind: 'query',
  description: 'Every steward, most recently updated first.',
  input: Schema.Struct({}),
  output: Schema.Array(StewardStatus),
  error: StewardError,
})

export const prStewardStop = defineOperation({
  id: 'prSteward.stop',
  kind: 'mutation',
  description: 'Stops stewarding a pull request: its triggers are disabled, history stays; prSteward.watch resumes it. Runs only when the person asked.',
  input: Id,
  output: StewardStatus,
  error: StewardError,
})

export const prStewardMerge = defineOperation({
  id: 'prSteward.merge',
  kind: 'mutation',
  personOnly: {
    step: 'merge it: `prSteward.merge` with `approved: true`',
    undo: 'revert the merge commit on the forge',
  },
  description:
    'Merges the pull request with gh, as a person’s explicit decision: requires `approved: true`, refuses any caller that is not a person (triggers and other agents never merge; the owner’s own agent in full access merges and the owner is told) and a pull request that is not open. Runs only when the person asked.',
  input: Schema.Struct({
    ...Id.fields,
    approved: ConfirmOptIn.annotate({ description: 'Required: the person merging confirms it.' }),
    method: Schema.optionalKey(Schema.Literals(['merge', 'squash', 'rebase'])).annotate({ description: 'Default merge.' }),
  }),
  output: StewardStatus,
  error: Schema.Union([StewardNotFound, GhFailed, StewardStorageFailed, MergeRefused, OperationDenied]),
})
