import { definePlugin } from '@notrecode/kernel/plugin'
import { RuntimeConfig } from '@notrecode/runtime-contracts/services'
import { Effect, Option, Schema } from 'effect'
import { PortalsOptions } from './settings.ts'

/** A host no browser can open as an origin (`0.0.0.0` accepts every interface, but names none). */
const wildcardHosts = new Set(['', '0.0.0.0', '::', '[::]'])

/** The one fleet setting portals reads: the coordinator's port, which a portal must never take. */
const FleetListen = Schema.Struct({ listen: Schema.optionalKey(Schema.Struct({ port: Schema.optionalKey(Schema.Number) })) })

/**
 * Portals (`portals.*`): one local `127.0.0.1` port of a thread owner's machine, reachable by everyone who may read the
 * thread, with an expiry, a revoke and an audit trail. Off by default: it opens a listener and forwards a local server,
 * so nothing is exposed unless someone asks. The runtime passes what only it knows: its own server and transport ports
 * (never portal targets) and the installation participant the gateway and the carriers act for.
 */
export const portalsBuiltin = {
  id: 'portals',
  description: 'A thread’s local dev server, opened as a portal for everyone who may read the thread: localhost only, an expiry, a revoke and an audit trail.',
  enabledByDefault: false,
  config: PortalsOptions,
  manifest: {
    tags: ['collaboration', 'remote'] as const,
    area: 'general' as const,
    name: 'Portals',
    requires: { plugins: ['threads'] },
    capabilities: { operations: ['portals.*'], permissions: ['net'] as const },
  },
  // Imported only when the entry is enabled, so a boot that leaves it off never evaluates the plugin.
  load: async (config: PortalsOptions) => {
    const { portalsPlugin } = await import('./plugin.ts')
    const base = portalsPlugin(config)
    return [
      definePlugin({
        id: base.id,
        version: base.version,
        operations: base.operations ?? [],
        // The owner and the reserved ports are known only once the runtime holds its config: keep the plugin's own
        // identity and defer its setup.
        setup: Effect.gen(function* () {
          const runtime = yield* RuntimeConfig
          const host = runtime.server.host
          const fleet = runtime.plugins.builtin['fleet']
          const fleetPort =
            fleet?.enabled === true
              ? Option.getOrUndefined(
                  Option.flatMap(Schema.decodeUnknownOption(FleetListen)(fleet.config ?? {}), settings => Option.fromNullishOr(settings.listen?.port)),
                )
              : undefined
          const reservedPorts = [
            ...(runtime.server.port === 0 ? [] : [runtime.server.port]),
            ...(fleetPort === undefined || fleetPort === 0 ? [] : [fleetPort]),
          ]
          return yield* portalsPlugin({
            ...config,
            owner: runtime.participant,
            reservedPorts,
            // One listener per open portal on the served host. A ticket URL names a host a browser resolves: the served
            // one when it is a real address, loopback when the bind only accepts every interface.
            gateway: {
              bindHost: wildcardHosts.has(host) ? '0.0.0.0' : host,
              urlHost: wildcardHosts.has(host) ? '127.0.0.1' : host,
            },
          }).setup
        }),
      }),
    ]
  },
}
