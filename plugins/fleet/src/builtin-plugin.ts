import { Host } from '@notrecode/host'
import { definePlugin } from '@notrecode/kernel/plugin'
import { RuntimeLocations } from '@notrecode/runtime-contracts/profile'
import { Effect, Option } from 'effect'
import { fleetOperations, hostedFleetPlugin } from './plugin.ts'
import type { FleetSettings } from './settings.ts'

/**
 * Shared by every installation of this user on this machine, whatever `NOTRECODE_HOME` or `HOME` a scratch serve sets:
 * the temporary directory, named per user because `/tmp` is shared on Linux.
 */
const portClaimDirectoryOf = Effect.gen(function* () {
  const host = yield* Effect.serviceOption(Host)
  if (Option.isNone(host)) return undefined
  const env = yield* host.value.env

  return `${env['TMPDIR'] ?? '/tmp'}/notrecode-fleet-ports-${env['USER'] ?? env['LOGNAME'] ?? 'user'}`
})

/**
 * The `fleet` built-in entry's plugin: the hosted coordinator, keeping its rejoin tokens in the installation's data
 * directory (`RuntimeLocations`), so a restart of `notre serve` admits its workers again.
 */
export const fleetBuiltinPlugin = (settings: FleetSettings) =>
  definePlugin({
    id: 'fleet',
    version: '1.0.0',
    operations: fleetOperations,
    setup: Effect.gen(function* () {
      const locations = Option.flatMap(yield* Effect.serviceOption(RuntimeLocations), Option.fromNullishOr)
      const stateDirectory = Option.getOrUndefined(Option.map(locations, each => each.dataDir))
      const portClaimDirectory = yield* portClaimDirectoryOf

      return yield* hostedFleetPlugin({ ...settings, stateDirectory, portClaimDirectory }).setup
    }),
  })
