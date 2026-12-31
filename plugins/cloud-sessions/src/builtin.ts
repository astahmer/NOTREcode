import { Schema } from 'effect'

/**
 * The `cloud-sessions` built-in entry, as data. Off by default: it is an experiment, and its later parts send code and
 * messages to a provider's computers. `notre plugins enable cloud-sessions` enables it.
 */
export const cloudSessionsBuiltin = {
  id: 'cloud-sessions',
  description:
    'cloud.preview: what starting a Codex cloud or Claude Code cloud session from a folder would do, and what would leave this machine. cloud.sessions: the record of each session and its next step. With personal confirmation, start and follow Codex cloud turns through the official CLI.',
  enabledByDefault: false,
  personSettings: ['verifiedAccess'],
  config: Schema.Struct({
    verifiedAccess: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
      description:
        'Codex access confirmed for each repository, environment and account. Remove an entry to ask again on its next start. Reset to clear all confirmations.',
    }),
  }),
  manifest: {
    tags: ['integrations', 'experimental'] as const,
    area: 'general' as const,
    name: 'Cloud sessions',
    requires: { plugins: ['tools', 'workspace'] },
    capabilities: { operations: ['cloud.*'], permissions: ['process', 'fs'] as const },
  },
  // Imported lazily: a boot never evaluates the plugin until the entry is enabled.
  load: async () => {
    const { cloudSessionsPlugin } = await import('./plugin.ts')
    return [cloudSessionsPlugin()]
  },
}
