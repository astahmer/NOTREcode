import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { VersionProvider } from './version-contract.ts'

export type InstallRuntime = typeof VersionProvider.Type

/**
 * The step notrecode runs, and the vendor page that documents it: an install command a person can check before approving
 * it. `npm`, `uv` and `pipx` are package managers whose argv is exact; `script` is the vendor's own one-liner, which a
 * shell runs — that is the only case `pipesScript` is true for.
 */
const HarnessInstallManager = Schema.Literals(['npm', 'uv', 'pipx', 'script'])

export const HarnessInstallCommand = Schema.Struct({
  manager: HarnessInstallManager,
  /** The exact argv, first word included. Never a shell string unless the vendor documents a piped script. */
  argv: Schema.Array(Schema.String),
  /** True when the vendor documents this install as a script piped into a shell: `argv` is then `sh -c '<the line>'`. */
  pipesScript: Schema.Boolean,
  /** The vendor page that documents this exact command, so a person can read it before approving. */
  documentedAt: Schema.String,
})
export type HarnessInstallCommand = typeof HarnessInstallCommand.Type

/**
 * What installing one harness CLI on this machine would do. `missing` is the only state `harness.install` acts on;
 * `installed` already answers, and `manual` names the command a person runs instead because this OS has no step
 * notrecode drives. Signing in is always the CLI's own: notrecode never reads the token that writes.
 */
export const HarnessInstallTarget = Schema.Struct({
  runtime: VersionProvider,
  executable: Schema.String,
  state: Schema.Literals(['missing', 'installed', 'manual']),
  /** Where the executable already is, when it is installed. */
  resolvedPath: Schema.NullOr(Schema.String),
  /** The official step for this OS, or `null` when this OS has none notrecode runs. */
  command: Schema.NullOr(HarnessInstallCommand),
  /** What running it changes on this machine, and what it does not. */
  effects: Schema.String,
  /** How to undo it, or that notrecode will not. */
  rollback: Schema.String,
  /** The CLI's own sign-in, run by the person afterwards: never a token notrecode reads or stores. */
  signIn: Schema.Struct({
    argv: Schema.Array(Schema.String),
    note: Schema.String,
  }),
  /** The immutable decision: recomputed before the side effect, and any change means a new approval. */
  fingerprint: Schema.String,
  /** One actionable sentence: the exact step, or why notrecode refuses. */
  hint: Schema.String,
})
export type HarnessInstallTarget = typeof HarnessInstallTarget.Type

export const HarnessInstallPlan = Schema.Struct({
  /** The fingerprint of the step a person approves. Nothing is written down: the install recomputes it and refuses a mismatch. */
  planId: Schema.String,
  createdAt: Schema.Number,
  /** One row, the runtime this plan was asked for: one install per approval keeps the decision readable. */
  targets: Schema.Array(HarnessInstallTarget),
})
export type HarnessInstallPlan = typeof HarnessInstallPlan.Type

export const HarnessInstallOutcome = Schema.Struct({
  runtime: VersionProvider,
  executable: Schema.String,
  state: Schema.Literals(['installed', 'already-installed', 'failed', 'manual']),
  resolvedPath: Schema.NullOr(Schema.String),
  exitCode: Schema.NullOr(Schema.Number),
  /** What the installer said, bounded and redacted: never a credential the vendor's script may print. */
  message: Schema.String,
  hint: Schema.String,
  signIn: Schema.Struct({
    argv: Schema.Array(Schema.String),
    note: Schema.String,
  }),
})
export type HarnessInstallOutcome = typeof HarnessInstallOutcome.Type

export const HarnessInstallReport = Schema.Struct({
  planId: Schema.String,
  startedAt: Schema.Number,
  finishedAt: Schema.Number,
  outcome: HarnessInstallOutcome,
})
export type HarnessInstallReport = typeof HarnessInstallReport.Type

/**
 * The machine changed between the plan and the install, so the approved command is not the one this machine would run
 * now. Nothing was executed, and the person plans again.
 */
export class HarnessInstallPlanStale extends Schema.TaggedError<HarnessInstallPlanStale>()('HarnessInstallPlanStale', {
  planId: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

export const harnessInstallPlan = defineOperation({
  id: 'harness.installPlan',
  kind: 'query',
  description:
    'Preview installing one agent CLI this machine does not have yet: the official command for this OS, the provider page that documents it, what it changes and how to undo it, then the CLI’s own sign-in. A package manager step (npm, uv, pipx) is exact argv and no shell; only a provider that documents its install as a piped script is planned as one, and it says so. Changes nothing and downloads nothing. Pass the printed planId to `harness.install`.',
  input: Schema.Struct({
    runtime: VersionProvider.annotate({ description: 'The CLI to install, for example `vibe` or `claude`.' }),
  }),
  output: HarnessInstallPlan,
})

export const harnessInstall = defineOperation({
  id: 'harness.install',
  kind: 'mutation',
  asksAs: 'installs a command-line agent',
  description:
    'Install one missing agent CLI through its official installer, after the person approved the exact command: it needs the planId `harness.installPlan` printed and confirm:true, recomputes that plan and refuses when the machine changed since. The installer runs with no credential of this installation in its environment, and once it exits 0 the CLI is started to prove it answers; the CLI’s own sign-in is the next step, and notrecode never reads the token it writes. Runs only when the person asked.',
  input: Schema.Struct({
    runtime: VersionProvider.annotate({ description: 'The CLI to install, as the plan named it.' }),
    planId: Schema.String.annotate({ description: 'The planId `harness.installPlan` printed for the command the person approved.' }),
    confirm: Schema.Literal(true).annotate({ description: 'The person ran the command the plan printed, or approved it having read it.' }),
  }),
  output: HarnessInstallReport,
  error: HarnessInstallPlanStale,
})
