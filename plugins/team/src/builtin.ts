import { definePlugin } from '@notrecode/kernel/plugin'
import { RuntimeConfig } from '@notrecode/runtime-contracts/services'
import { FederationSettings } from '@notrecode/federation/settings'
import { Effect, Layer, Option, Schema } from 'effect'
import { TeamOptions } from './settings.ts'

/**
 * Team space (`team.*`): a signed roster of installations working on the same repository, the commit trailer that links
 * a landed commit back to its thread, and resolving a commit or a link to that thread. Off by default: being seen by
 * teammates, and putting the owner key into a git history that may be pushed, is opt-in.
 *
 * The team plugin signs with the installation key federation already stores, so the entry builds the same
 * `layerFederatedInstallation` the federation entry does (same sqlite row, same did) and hands its services to the
 * plugin's setup. Loading it therefore costs nothing until the entry is enabled.
 */
export const teamBuiltin = {
  id: 'team',
  description:
    'Team space: a signed roster of installations on the same repository, commit trailers back to a thread, and resolving a commit or link to its thread.',
  enabledByDefault: false,
  // A switch turned on here means the installation shares (M34).
  people: true as const,
  config: TeamOptions,
  // A thread may switch its own commit trailer off: Settings writes it, config.resolve reads it.
  threadSettings: ['commitTrailers'],
  manifest: {
    tags: ['collaboration', 'vcs'] as const,
    area: 'general' as const,
    name: 'Team',
    requires: { plugins: ['threads', 'members', 'federation'] },
    capabilities: { operations: ['team.*'] },
  },
  // Imported only when the entry is enabled, so a boot that leaves it off never evaluates the plugin.
  load: async () => {
    const [{ teamPlugin }, node, hosted] = await Promise.all([
      import('./plugin.ts'),
      import('@notrecode/federation/node'),
      import('@notrecode/federation/hosted'),
    ])
    return [
      definePlugin({
        id: teamPlugin.id,
        version: teamPlugin.version,
        operations: teamPlugin.operations ?? [],
        setup: Effect.gen(function* () {
          const config = yield* RuntimeConfig
          // The federation entry this one requires decoded the same settings; an invalid document already failed there.
          const federation = Option.getOrElse(
            Schema.decodeUnknownOption(FederationSettings)(config.plugins.builtin['federation']?.config ?? {}),
            (): FederationSettings => ({}),
          )
          const url = yield* hosted.federationPublicUrl(federation)
          const services = yield* Layer.build(node.layerFederatedInstallation({ url }))
          return yield* Effect.provideContext(teamPlugin.setup, services)
        }),
      }),
    ]
  },
}
