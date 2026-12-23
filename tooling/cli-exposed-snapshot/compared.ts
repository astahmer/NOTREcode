import { Effect, Schema } from 'effect'

/**
 * The reads a one-shot command may answer from a boot of only their plan's plugins, because a comparison ran each one on
 * that boot and on every built-in and both gave the same answer, with data in it. A read that is not here boots every
 * built-in: a plan names who contributes to the read itself, not to what its implementation calls, so an answer nobody
 * compared may lack something. `models.providers` did on 2026-12-23: it calls `models.list`, and without the accounts
 * plugin every provider that needs a key read as unavailable.
 *
 * `node apps/cli/bench/compared-reads.ts` is that comparison (README.md says how to add a read). A read that fails there,
 * answers with nothing, stores something of its own or starts again on every built-in is left out.
 *
 * The shipped table carries the result: an operation has `builtins` there only when it is listed here, and an installation's
 * own manifest narrows only what that table narrows (`apps/cli/src/exposed/manifest.ts`), so the CLI names no plugin operation.
 */
export const comparedReads: ReadonlySet<string> = new Set([
  'accounts.detect',
  'accounts.list',
  'accounts.recovery',
  'agent.queue.list',
  'agentPresets.list',
  'agentPresets.resolve',
  'agents.events',
  'agents.ofThread',
  'agents.threads',
  'annotations.list',
  'approvals.getMode',
  'artifacts.list',
  'config.diff',
  'config.export',
  'config.get',
  'config.location',
  'config.schema',
  'config.search',
  'decide.callers',
  'delegation.threadBackgroundJobs',
  'delegation.threadSubagents',
  'fork.status',
  'fs.browseRoots',
  'goals.list',
  'handoff.brief',
  'harness.grants',
  'harness.installPlan',
  'host.queue',
  'improve.signals',
  'inbox.counts',
  'instructions.list',
  'instructions.resolve',
  'keepAwake.status',
  'messages.list',
  'models.list',
  'models.recommend',
  'notifications.categories',
  'notifications.route',
  'participants.get',
  'participants.resolve',
  'plans.get',
  'processes.count',
  'processes.limits',
  'processes.probe',
  'profiles.list',
  'projects.browse',
  'projects.list',
  'questions.list',
  'questions.pending',
  'reviews.list',
  'reviews.threadDiff',
  'runs.kinds',
  'runs.list',
  'runs.storage',
  'secrets.backends',
  'server.clients',
  'sessions.search',
  'sessions.show',
  'sessions.sources',
  'skills.diff',
  'skills.get',
  'skills.history',
  'skills.list',
  'threads.archiveHolds',
  'threads.export',
  'threads.facts',
  'threads.get',
  'threads.housekeeping',
  'threads.list',
  'threads.model',
  'threads.purgeable',
  'threads.search',
  'threads.seen',
  'threads.seenMany',
  'threads.titles',
  'threads.tree',
  'threads.turns',
  'toolchain.plan',
  'toolchain.requirements',
  'triggers.list',
  'triggers.sources',
  'usage.dashboard',
  'usage.report',
  'usage.requests',
  'usage.thread',
  'usage.threadTiming',
  'vcs.diff',
  'vcs.file',
  'vcs.log',
  'vcs.paths',
  'vcs.show',
  'watchtower.sources',
  'web.origins',
  'web.providers',
  'webmcp.page',
  'workspace.readRoots',
  'workspaces.changes',
  'workspaces.diff',
  'workspaces.forgeInspection',
  'workspaces.get',
  'workspaces.list',
  'workspaces.paths',
  'workspaces.project',
  'workspaces.recipe',
  'workspaces.revision',
  'workspaces.startOptions',
  'workspaces.status',
  'workstream.check',
  'workstream.history',
])

/**
 * The writes a one-shot command may run on a boot of only their plan's plugins: none yet, so every write boots every
 * built-in. A write cannot be run again when it lacks something, so one is added only after a comparison covered its
 * answer and what it stored. `agentPresets.set`, `disk.rootAssign`, `host.open` and `notifications.sendTest` are known to
 * answer differently on their plan's set (apps/cli/bench/boot-audit.md, 2026-12-12).
 */
export const comparedWrites: ReadonlySet<string> = new Set<string>()

/** An operation listed as compared with the full boot got no boot set, so it would start in full without anyone noticing. */
class ComparedSetMissing extends Schema.TaggedError<ComparedSetMissing>()('ComparedSetMissing', {
  operations: Schema.Array(Schema.String),
  message: Schema.String,
  hint: Schema.String,
}) {}

/** Refuses a snapshot where a listed operation derives no boot set. */
export const requireComparedSets = (options: {
  readonly compared: ReadonlySet<string>
  readonly operations: ReadonlyArray<{ readonly operation: string; readonly builtins?: ReadonlyArray<string> | undefined }>
}): Effect.Effect<void, ComparedSetMissing> => {
  const narrowed = new Set(options.operations.filter(operation => operation.builtins !== undefined).map(operation => operation.operation))
  const wrong = [...options.compared].filter(id => !narrowed.has(id))
  if (wrong.length === 0) return Effect.void
  return Effect.fail(
    new ComparedSetMissing({
      operations: wrong,
      message: `${wrong.join(', ')}: listed as compared with the full boot, but this boot derived no boot set for it.`,
      hint: 'Take an operation that is gone or cannot narrow out of tooling/cli-exposed-snapshot/compared.ts, then run node --run regen -- --only cli-exposed.',
    }),
  )
}
