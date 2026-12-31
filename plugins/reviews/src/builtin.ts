import { ReviewsSettings } from './settings.ts'

/**
 * Review gates and approval envelopes (`reviews.*`, `envelopes.*`). On by default because both cost nothing until used:
 * every gate is `off` unless config turns it on, and an envelope only exists once a human creates one. `mode` is also a
 * thread setting (`notre config set reviews.mode human --thread <id>`). The `envelopes` plugin id is in `approvalIssuers`.
 */
export const reviewsBuiltin = {
  id: 'reviews',
  description: 'Reviews (a run ends in review until a human or a reviewer agent decides), line comments on changes, and approval envelopes.',
  enabledByDefault: true,
  config: ReviewsSettings,
  threadSettings: ['mode'],
  manifest: {
    tags: ['agents', 'vcs'] as const,
    area: 'models' as const,
    requires: { plugins: ['threads', 'runs'] },
    capabilities: { operations: ['reviews.*', 'envelopes.*'] },
  },
  notificationKinds: async () => (await import('./notification.ts')).reviewNotificationKinds,
  load: async (config: ReviewsSettings) => {
    const [{ reviewsPlugin }, { envelopesPlugin }, { resolveSetting }, { ReviewMode }] = await Promise.all([
      import('./reviews-plugin.ts'),
      import('./envelopes-plugin.ts'),
      import('@notrecode/runtime-contracts/config-resolve'),
      import('./contracts.ts'),
    ])
    return [
      reviewsPlugin({
        ...config,
        threadMode: thread => resolveSetting({ key: 'reviews.mode', threadId: thread, schema: ReviewMode, threadOnly: true }),
      }),
      envelopesPlugin,
    ]
  },
}
