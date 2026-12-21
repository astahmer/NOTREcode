import { IntegrationQueueOptions } from './contracts.ts'

const loadQueue = async (config: IntegrationQueueOptions) => {
  const { integrationQueuePlugin } = await import('./plugin.ts')

  return [integrationQueuePlugin(config)]
}

/**
 * The integration queue (`integrations.*`). Off by default: landing thread workspaces through a queue instead of a bare
 * `workspaces.integrate` is a workflow choice, and its setup migrates SQLite tables and starts the pump. Enable it with
 * `plugins.builtin.integration-queue.enabled: true`; `reviews.accept` and the backlog still integrate immediately.
 */
export const integrationQueueBuiltin = {
  id: 'integration-queue',
  description: 'Serialize thread landings per target: rebase, run the project checks, land, or park the entry with the recovery in the thread.',
  enabledByDefault: false,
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
