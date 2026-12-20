import { DiscoverySettings, type DiscoveryOptions } from './settings.ts'

/**
 * The `federation-discovery` built-in entry, as data (`discovery.*`). Off by default: nothing is published until the
 * installation lists the kinds it offers in `federation-discovery.publish`, and nothing is searched until a peer url is in
 * `federation-discovery.peers`. Entries are signed with the installation key, expire on their TTL and can be revoked.
 */
export const federationDiscoveryBuiltin = {
  id: 'federation-discovery',
  description:
    'Public discovery: opt-in, installation-signed, expiring and revocable entries for agents, skills, packs and compute offers; other installations search them over federation.',
  enabledByDefault: false,
  config: DiscoverySettings,
  manifest: {
    tags: ['remote', 'experimental'] as const,
    area: 'advanced' as const,
    name: 'Federation discovery',
    capabilities: { operations: ['discovery.*'] },
  },
  load: async (config: DiscoveryOptions) => {
    const { makeDiscoveryPlugin } = await import('./plugin.ts')
    return [makeDiscoveryPlugin(config)]
  },
}
