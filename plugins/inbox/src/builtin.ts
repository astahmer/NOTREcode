import { definePlugin } from '@notrecode/kernel/plugin'
import { NotificationInstallation, NotificationRoutes } from '@notrecode/runtime-contracts/notifications'
import { Secrets } from '@notrecode/runtime-contracts/secrets'
import { RuntimeConfig } from '@notrecode/runtime-contracts/services'
import { Effect, Option, Redacted } from 'effect'
import { InboxConfig } from './settings.ts'

/**
 * The `inbox` built-in entry, as data (the runtime builds the registry entry from it, `distribution-entries.ts`). The
 * kinds the center accepts and the writers whose mentions reach it come from the host that composed the producers
 * (`NotificationInstallation`); its delivery policy asks whichever router is loaded through `notify.route`. With
 * `webPush` configured it also loads `web-push`.
 */
export const inboxBuiltin = {
  id: 'inbox',
  description: 'Attention inbox: approvals, failures, finished runs, mentions and notifications per participant.',
  enabledByDefault: true,
  config: InboxConfig,
  manifest: {
    tags: ['collaboration'] as const,
    area: 'general' as const,
    // The inbox observes runs.* and messages.send, so both must be in the same generation.
    requires: { plugins: ['threads', 'runs'] },
    capabilities: { operations: ['inbox.*', 'notifications.*', 'push.*'] },
  },
  load: async (config: InboxConfig) => {
    const [{ makeInboxPlugin }, { routedDeliveryPolicy }, { drainObserversOnClose }] = await Promise.all([
      import('./plugin.ts'),
      import('./delivery-policy.ts'),
      import('./drain-observers.ts'),
    ])
    const options = {
      directory: config.directory,
      // One resolver serves the center and the router: membership decides most audiences, the team roster the rest.
      resolveAudience: NotificationRoutes.resolveAudience,
      terminalNotifications: config.terminalNotifications,
      categories: config.categories,
      autoArchive: config.autoArchive,
      deliveryPolicy: routedDeliveryPolicy,
    }
    const center = definePlugin({
      ...makeInboxPlugin(options),
      setup: Effect.gen(function* () {
        const installation = yield* Effect.serviceOption(NotificationInstallation)
        // The kinds the center accepts, each from its one in-process producer.
        const notificationKinds = Option.isNone(installation) ? [] : yield* installation.value.kinds
        // Texts other plugins write whose @mentions reach the inbox, each observing its own write.
        const mentionObservers = Option.isNone(installation) ? [] : yield* installation.value.mentionObservers
        const runtime = yield* RuntimeConfig
        return yield* makeInboxPlugin({ ...options, notificationKinds, mentionObservers, notificationOwner: runtime.participant }).setup
      }),
    })
    const webPush = config.webPush
    // Its rows are written by detached observe taps: a closing runtime lets them finish before storage closes.
    if (webPush === undefined) return [drainObserversOnClose(center, { timeout: '2 seconds' })]
    const { webPushPlugin } = await import('./web-push/plugin.ts')
    const { pushOperations } = await import('./web-push/contracts.ts')
    const { pushSettingsSection } = await import('./ui-metadata.ts')
    const { contributeUi } = await import('@notrecode/runtime-contracts/ui')
    return [
      drainObserversOnClose(center, { timeout: '2 seconds' }),
      // Its own plugin (`web-push`), so the plan says which channels send; the key resolves server-side per send.
      drainObserversOnClose(
        definePlugin({
          id: 'web-push',
          version: '0.1.0',
          operations: pushOperations,
          setup: Effect.gen(function* () {
            const secrets = yield* Secrets
            const plugin = webPushPlugin({ ...webPush, resolveSecret: ref => Effect.map(secrets.resolve(ref), Redacted.value) })

            return [...(yield* plugin.setup), contributeUi({ plugin: 'web-push', entries: [pushSettingsSection] })]
          }),
        }),
        { timeout: '2 seconds' },
      ),
    ]
  },
}
