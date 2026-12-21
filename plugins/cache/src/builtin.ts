import { CacheOptions as CacheConfig } from './settings.ts'

/**
 * The fleet coordinator's result cache (`cache.*`). Off by default: a machine earns and reuses its own passes from its
 * local directory store, and sharing them with the fleet is a server's decision (a `notre serve` with this entry on).
 *
 * When it is on, the server profile mounts Turborepo's `/v8/artifacts/:hash` beside the transport, so a machine with no
 * R2 credentials reads and writes the same entries the Worker in `deploy/` serves. The trust model does not change: an
 * entry is signed by the machine that earned it, and a gate accepts only a signature from `tooling/cache/trusted-keys.json`.
 */
export const cacheBuiltin = {
  id: 'cache',
  description: 'Lets your machines reuse a check or test result that already passed for the exact same code, so the same work is not run again.',
  enabledByDefault: false,
  config: CacheConfig,
  manifest: {
    tags: ['storage', 'remote'] as const,
    area: 'data' as const,
    name: 'Result cache',
    requires: { plugins: [] },
    capabilities: { operations: ['cache.*'] },
  },
  // Imported only when the entry is enabled, so a boot that leaves it off never evaluates the plugin.
  load: async (config: CacheConfig) => [(await import('./plugin.ts')).cachePlugin(config)],
}
