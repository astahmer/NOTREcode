import { definePlugin } from '@notrecode/kernel/plugin'
import { Secrets } from '@notrecode/runtime-contracts/secrets'
import { Effect, Redacted } from 'effect'
import { PairedServersOptions } from './settings.ts'

/**
 * The servers this installation signs into (VISION §5.14): paired with a one-time code (`notre servers add`, Add a
 * machine…), listed and opened by name, started threads on, and their threads listed beside this server's own. On by
 * default; the tokens stay on this machine, in the secret store.
 */
export const pairedServersBuiltin = {
  id: 'paired-servers',
  description: 'The servers this installation signs into: paired with a one-time code, opened by name, and their threads listed here.',
  enabledByDefault: true,
  config: PairedServersOptions,
  machineSettings: ['servers'],
  manifest: {
    tags: ['remote'] as const,
    area: 'general' as const,
    name: 'Paired servers',
    hosts: ['web'] as const,
    requires: { plugins: ['threads'] },
    capabilities: {
      operations: ['web.servers', 'web.open', 'web.serverInvoke', 'web.serverTurns', 'web.serverStart', 'servers.*'],
      permissions: ['net'] as const,
    },
  },
  load: async (config: PairedServersOptions) => {
    const [{ pairedServersPlugin }, { operations }] = await Promise.all([import('./plugin.ts'), import('./contracts.ts')])
    return [
      definePlugin({
        id: 'paired-servers',
        version: '0.1.0',
        operations,
        setup: Effect.gen(function* () {
          const secrets = yield* Secrets
          // `web.open` reads a paired server's `secret:ALIAS` token here, on the machine that keeps it, and sends it only to
          // the server that issued it.
          return yield* pairedServersPlugin({ ...config, resolveSecret: ref => Effect.map(secrets.resolve(ref), Redacted.value) }).setup
        }),
      }),
    ]
  },
}
