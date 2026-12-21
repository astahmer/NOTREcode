import { ReviewMode } from '@notrecode/reviews/contracts'
import { ReviewsSettings } from '@notrecode/reviews/settings'
import { importIfInstalled } from '@notrecode/runtime-contracts/not-installed'
import { builtin, type BuiltinPlugin } from './builtins.ts'
import { resolveSetting } from './config-resolve.ts'
import { loadPlugin } from './plugin-loader.ts'

/**
 * Review gates and approval envelopes (`reviews.*`, `envelopes.*`). On by default because both cost nothing until used:
 * every gate is `off` unless config turns it on, and an envelope only exists once a human creates one. `mode` is also a
 * thread setting (`notre config set reviews.mode human --thread <id>`). The `envelopes` plugin id is in `approvalIssuers`.
 */
export const reviewsBuiltin = (): BuiltinPlugin =>
  builtin({
    id: 'reviews',
    description: 'Review gates (a run ends in review until a human or a reviewer agent decides), diff line comments, and approval envelopes.',
    enabledByDefault: true,
    config: ReviewsSettings,
    threadSettings: ['mode'],
    manifest: {
      tags: ['agents', 'vcs'],
      area: 'models',
      requires: { plugins: ['threads', 'runs'] },
      capabilities: { operations: ['reviews.*', 'envelopes.*'] },
    },
    notificationKinds: async () => (await importIfInstalled(() => import('@notrecode/reviews/notification')))?.reviewNotificationKinds ?? [],
    load: async config => {
      const { envelopesPlugin, reviewsPlugin } = await loadPlugin('@notrecode/reviews')
      return [
        reviewsPlugin({
          ...config,
          threadMode: thread => resolveSetting({ key: 'reviews.mode', threadId: thread, schema: ReviewMode, threadOnly: true }),
        }),
        envelopesPlugin,
      ]
    },
  })
