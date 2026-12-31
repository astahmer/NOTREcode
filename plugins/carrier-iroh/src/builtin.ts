import { IrohOptions } from './config.ts'

/**
 * The iroh carrier of the relay's path ladder. Off by default: with `relays` unset it contacts n0's public iroh relays
 * for hole punching, a third party, and the relay path already works without it. When on, the relay listens on iroh
 * while it serves, a `code` offer lists the iroh reach, and a joiner races LAN direct, iroh and the relay, keeping the
 * first that connects. `relays: []` keeps iroh to LAN and address-known direct paths, never n0. Imported only when
 * enabled, so a boot that leaves it off never evaluates the native binding.
 */
export const carrierIrohBuiltin = {
  id: 'carrier-iroh',
  description: 'Direct paths between installations for relay pairing and help sessions over iroh (QUIC hole punching), raced against the relay.',
  enabledByDefault: false,
  config: IrohOptions,
  manifest: {
    tags: ['remote', 'experimental'] as const,
    area: 'advanced' as const,
    name: 'iroh carrier',
    capabilities: { operations: [], permissions: ['net'] as const },
  },
  load: async (config: IrohOptions) => {
    const { carrierIrohPlugin } = await import('./plugin.ts')
    return [carrierIrohPlugin(config)]
  },
}
