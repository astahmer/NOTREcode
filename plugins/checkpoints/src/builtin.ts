import { Schema } from 'effect'

const CheckpointsConfig = Schema.Struct({
  eachTurn: Schema.optionalKey(Schema.Boolean).annotate({
    description: '`false` keeps manual `checkpoints.create` and skips the automatic checkpoint at every turn start.',
  }),
  retention: Schema.optionalKey(
    Schema.Struct({ maxPerThread: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100_000 }))) }),
  ).annotate({ description: 'Checkpoints kept per thread (default 100); older ones go with the blobs only they used.' }),
})
type CheckpointsConfig = typeof CheckpointsConfig.Type

/**
 * The `checkpoints` built-in entry, as data. With Runs loaded its turn seam wraps `runs.start`, its
 * rewind reads the JJ workspace. It reads the project's files, so a boot without a project leaves it off.
 */
export const checkpointsBuiltin = {
  id: 'checkpoints',
  description: 'A checkpoint at every agent turn start; rewind files and messages together.',
  enabledByDefault: true,
  // Every server surface that serves a project turns it on (`ServerStarts`): it reads the project's tree.
  startsOnServer: 'with-project' as const,
  config: CheckpointsConfig,
  manifest: { area: 'data' as const, tags: ['vcs', 'storage'] as const, requires: { plugins: ['threads'] } },
  load: async (config: CheckpointsConfig) => {
    const { entryPlugin } = await import('./entry-plugin.ts')
    return [entryPlugin(config)]
  },
}
