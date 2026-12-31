import { Schema } from 'effect'

/** `plugins.builtin.compute-local.config`: fleet worker processes on this machine. */
export const LocalComputeSettings = Schema.Struct({
  /** Where each machine gets its directory (blob cache, snapshots, worker.log). Default `$TMPDIR/notrecode-compute`. */
  homeRoot: Schema.optionalKey(Schema.String).annotate({
    description: 'Where each local machine gets its folder (blob cache, snapshots, worker.log). Default `$TMPDIR/notrecode-compute`.',
  }),
  /** Absolute Node executable that runs the worker. Default: the one running notrecode. */
  nodePath: Schema.optionalKey(Schema.String).annotate({ description: 'Absolute Node executable that runs the worker. Default: the one running notrecode.' }),
  /** What a local machine is billed at, for budgets (micro-dollars per hour). Default 0. */
  costMicrosPerHour: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description: 'What a local machine is billed at for budgets, in micro-dollars per hour. Default 0.',
  }),
})
export type LocalComputeSettings = typeof LocalComputeSettings.Type
