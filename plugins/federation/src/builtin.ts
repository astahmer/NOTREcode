import { FederationSettings } from './settings.ts'

/**
 * The `federation` built-in entry, as data. Off by default: on, it creates the installation's `did:key` on first boot and
 * the server profile mounts the peer-facing app under `/federation/`.
 */
export const federationBuiltin = {
  id: 'federation',
  description: "This installation's did:key identity, capabilities granted to other installations, and the for other installations app they call.",
  enabledByDefault: false,
  config: FederationSettings,
  // Who this installation is to its peers: kept in the installation, never in a person's profile.
  machineSettings: ['publicUrl', 'other installationTimeoutMs', 'redaction'],
  manifest: {
    tags: ['remote', 'security'] as const,
    area: 'advanced' as const,
    name: 'Federation',
    requires: { plugins: ['threads'] },
    capabilities: {
      operations: [
        'identities.*',
        'capabilities.*',
        'revocations.*',
        'resources.*',
        'hosting.*',
        'federation.*',
        'other installations.*',
        'workers.*',
        'shares.*',
        'redaction.*',
      ],
      permissions: ['net'] as const,
    },
  },
  load: async (config: FederationSettings) => {
    const { hostedFederationPlugin } = await import('./hosted.ts')
    return [hostedFederationPlugin(config)]
  },
}
