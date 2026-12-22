import { Schema } from 'effect'

/**
 * `pairing.*`: the pairing contract and its seam across methods. Off by default like the relay and assist that ship its
 * methods: this built-in ships none of its own, and another plugin turns it on through `requires.plugins`.
 */
export const pairingBuiltin = {
  id: 'pairing',
  description: 'Pairing contract: which methods this installation has, minting an offer, joining one, and the owner deciding who gets in.',
  enabledByDefault: false,
  config: Schema.Struct({}),
  manifest: {
    tags: ['remote', 'security'] as const,
    area: 'advanced' as const,
    capabilities: { operations: ['pairing.*'] },
  },
  load: async () => {
    const { pairingPlugin } = await import('./plugin.ts')
    return [pairingPlugin()]
  },
}
