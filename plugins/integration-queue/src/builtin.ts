import { IntegrationQueueOptions } from './contracts.ts'

const loadQueue = async (config: IntegrationQueueOptions) => {
  const { integrationQueuePlugin } = await import('./plugin.ts')

  return [integrationQueuePlugin(config)]
}

/**
 * The integration queue (`integrations.*`, `landing.*`). On by default: a Land reaches the base through
 * `landing.enqueue`, so an installation without the queue could not land anything — its setup migrates three SQLite
 * tables and pumps only when an entry is queued. It lands a plain project locally with no fleet and no declared checks
 * (`remote` and `fleet` are unset), and does no recurring work on an idle queue: the fleet ledger's watch and interval
 * start only when `integration-queue.fleet` names its files. Turn it off with
 * `notre plugins disable integration-queue` (`plugins.builtin.integration-queue.enabled: false`): every surface still
 * boots, and `landing.enqueue` then answers that it has no implementation.
 */
export const integrationQueueBuiltin = {
  id: 'integration-queue',
  description: 'Serialize thread landings per target: rebase, run the project checks, land, or leave the entry not landed with the recovery in the thread.',
  enabledByDefault: true,
  config: IntegrationQueueOptions,
  manifest: {
    tags: ['vcs', 'agents'] as const,
    area: 'models' as const,
    requires: { plugins: ['runs', 'workspace'] },
    capabilities: { operations: ['integrations.*', 'landing.*'] },
  },
  notificationKinds: async () => (await import('./notification.ts')).queueNotificationKinds,
  load: loadQueue,
}
