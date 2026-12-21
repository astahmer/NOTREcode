import { RelayOptions } from './config.ts'

/**
 * Phone and helper access through an end-to-end encrypted relay (`devices.*`, `relay.*`, and the pairing protocol's
 * `pairing.*`). Off by default, like Paseo's relay: it dials out to a third party. When on, `notre pair` mints pairing
 * links and `notre serve` holds the relay connection (`relay.serve`); a paired device gets `@default` unless its pairing
 * listed more, expanded with `exposureOf`.
 *
 * The pairing contract comes with it: this built-in is what gives an installation a way to pair, and the relay's own
 * `link` and `code` methods are the two it ships. Another method (assist's `invite`) appends its row the same way.
 */
export const relayBuiltin = {
  id: 'relay',
  description: 'Reach this installation from a phone or a helper through an end-to-end encrypted relay: QR and code pairing, devices, revocation.',
  enabledByDefault: false,
  config: RelayOptions,
  manifest: {
    tags: ['remote'] as const,
    area: 'advanced' as const,
    name: 'Relay',
    capabilities: { operations: ['devices.*', 'relay.*', 'pairing.*'], permissions: ['net'] as const },
    // Turned on, it still reaches nobody until it knows which relay to dial: Enable leads straight here. Never the first
    // run's question (owner round 37): a new installation has no relay deployed, and pairing a phone is where it matters.
    onboarding: [
      {
        id: 'relay-url',
        title: 'Choose the relay to dial',
        hint: 'relay.url is the wss:// address of the relay this installation keeps a connection to and your phone or another installation joins; it only forwards encrypted bytes. notrecode hosts no public relay: deploy the Cloudflare relay in deploy/ (wss://<worker host>) or run the Node relay on a machine both sides reach, then paste its address.',
        check: { operation: 'relay.status', path: 'url' },
        action: {
          operation: 'config.set',
          input: { key: 'relay.url', value: '{{url}}' },
          label: 'Use this relay',
          prompts: [{ key: 'url', label: 'Relay address (wss://…)' }],
        },
        command: 'notre config set relay.url wss://<relay host>',
        unattended: 'leave' as const,
        firstRun: false,
      },
    ],
  },
  // A served installation keeps its outbound relay connection while it serves.
  serves: [{ operation: 'relay.serve', hint: 'the relay connection stopped; check plugins.builtin.relay.config.url, then restart notre serve' }],
  load: async (config: RelayOptions) => {
    const [{ relayPlugin }, { pairingPlugin }, { exposureOf }] = await Promise.all([
      import('./plugin.ts'),
      import('@notrecode/pairing/plugin'),
      import('@notrecode/runtime-contracts/exposure-groups'),
    ])
    return [relayPlugin({ ...config, expandExposure: exposureOf }), pairingPlugin()]
  },
}
