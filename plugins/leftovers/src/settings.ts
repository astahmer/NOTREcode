import { Schema } from 'effect'

/** A kind as the settings registry shows it. */
const Kind = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/))

/** What `plugins.builtin.leftovers.config` holds. */
export const LeftoversSettings = Schema.Struct({
  /** The kinds to fan out over. Default `process`, `workspace`, `unlanded-thread`, `jj-workspace`, `git-lock`, `run`, `artifact`, `node-compile`, `cli-commands`, `keeper-spool`, `keeper-log`, `claude-transcript`, `serve-log`, `owned`, `trigger`, `pull-request-ref`, and `worker-run` where the fleet coordinator runs. */
  kinds: Schema.optionalKey(Schema.Array(Kind)).annotate({
    description:
      'The kinds to fan out over. Default `process`, `workspace`, `unlanded-thread`, `jj-workspace`, `git-lock`, `run`, `artifact`, `node-compile`, `cli-commands`, `keeper-spool`, `keeper-log`, `claude-transcript`, `serve-log`, `owned`, `trigger`, `pull-request-ref`, and `worker-run` where the fleet coordinator runs.',
  }),
  /** Grace period: a leftover younger than this many days is left alone. Default 7. */
  olderThanDays: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description: 'Grace period: a leftover younger than this many days is left alone. Default 7.',
  }),
  /** Answer the last scan while it is fresh, instead of scanning again each time the panel opens. Default off. */
  autoScan: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Answer the last scan while it is fresh, instead of scanning again each time the Leftovers panel opens. Default off.',
  }),
  /** How long a scan stays fresh with auto-scan on, and how long after one automatic clean-up the next one runs. Default 60. */
  autoScanIntervalMinutes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))).annotate({
    description:
      'How many minutes a scan stays fresh while auto-scan is on, and how long after one automatic clean-up ended the next one runs, also across a restart of the server. Default 60.',
  }),
  /** Remove the removable workspaces of archived threads on a timer, without force, and the scratch homes and artifacts of long-archived ones. Default off. */
  autoReap: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      'Apply configured cache budgets, keeper cleanup, log rotation and explicitly enabled transcript retention. Every autoScanIntervalMinutes, remove the workspaces of archived threads a removal would take, without force: one holding unlanded work, ignored files, a live session or a process that works in its folder stays. A workspace made by hand, with no thread, is only listed. Also removes the scratch homes and the artifacts of threads archived autoReapAfterDays ago, never a picture, a page, a report, a patch or a data file. Default off.',
  }),
  /** With auto-reap on, how many days after its thread's archive a scratch home or an unpinned artifact is removed. Default 7. */
  autoReapAfterDays: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description:
      'With autoReap on, remove a scratch home or an artifact once its thread was archived or deleted this many days ago. A picture, a recording, a page, a report, a patch, a data file, a scratch home that holds one or whose own file store or database holds a stored file, a pinned or held artifact, and anything of an open thread, stays. Default 7.',
  }),
  /** How many branches a remote the ledger names may hold before Leftovers warns. Default 20. */
  branchBudget: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))).annotate({
    description:
      'How many branches a remote may hold before Leftovers warns, counted from what this machine last fetched for each remote a recorded branch lives on. Default 20.',
  }),
})
export type LeftoversSettings = typeof LeftoversSettings.Type
