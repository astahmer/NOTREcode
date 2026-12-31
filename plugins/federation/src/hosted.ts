import { definePlugin } from '@notrecode/kernel/plugin'
import { FederationMount, FederationPeerClient, RuntimeServerAddress } from '@notrecode/runtime-contracts/services'
import { Context, Effect, Layer, Option, Ref, Schema } from 'effect'
import { KeyIdentities } from '@notrecode/runtime-contracts/key-identity'
import { layerFederatedInstallation } from './node.ts'
import { federationPlugin, makeFederationPlugin } from './plugin.ts'
import { makeFederationApp } from './server.ts'
import { FederationEvents, LocalInstallation } from './services.ts'
import type { FederationSettings } from './settings.ts'

class FederationAddressUnfixed extends Schema.TaggedError<FederationAddressUnfixed>()('FederationAddressUnfixed', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const publicUrlHint = 'Set federation.publicUrl to the URL other installations reach this installation at'

/**
 * The URL peers reach this installation at: `publicUrl`, else the server's address. Peers reach a federated installation
 * by the URL in its host records, so a moving port or a wildcard host fails with the setting to fix.
 */
export const federationPublicUrl = Effect.fn('federation public url')(function* (settings: FederationSettings) {
  if (settings.publicUrl !== undefined) return settings.publicUrl
  const address = yield* Effect.serviceOption(RuntimeServerAddress)
  if (Option.isNone(address))
    return yield* new FederationAddressUnfixed({
      message: 'federation needs the URL other installations reach this installation at',
      hint: `${publicUrlHint}.`,
    })
  const server = address.value
  const everyAddress = server.host === '0.0.0.0' || server.host === '::'
  if (server.port === 0 || everyAddress)
    return yield* new FederationAddressUnfixed({
      message: `federation needs a fixed, reachable address, but server is ${server.host}:${server.port}`,
      // A fixed port does not help a server that listens on every address: only the URL says which one peers use.
      hint: server.port === 0 && !everyAddress ? `${publicUrlHint}, or server.port to a fixed port.` : `${publicUrlHint}.`,
    })

  return `http://${server.host}:${server.port}`
})

/**
 * The `federation` built-in entry's plugin: ensures the installation identity (created on first boot), sets up the
 * federation operations, and hands the peer-facing app to the server profile (`FederationMount`). The identity lives
 * exactly as long as the generation, like every other plugin resource.
 */
export const hostedFederationPlugin = (settings: FederationSettings) =>
  definePlugin({
    id: federationPlugin.id,
    version: federationPlugin.version,
    operations: federationPlugin.operations ?? [],
    setup: Effect.gen(function* () {
      const url = yield* federationPublicUrl(settings)
      const peerHttpClient = Option.getOrUndefined(yield* Effect.serviceOption(FederationPeerClient))
      const services = yield* Layer.build(layerFederatedInstallation({ url, peerHttpClient }))
      const contributions = yield* Effect.provideContext(
        makeFederationPlugin({ redaction: settings.redaction, peerTimeoutMs: settings.peerTimeoutMs }).setup,
        services,
      )
      const installation = Context.get(services, LocalInstallation)
      const identities = Context.get(services, KeyIdentities)
      const events = Context.get(services, FederationEvents)
      const mount = yield* Effect.serviceOption(FederationMount)
      if (Option.isSome(mount))
        yield* Ref.set(
          mount.value,
          Option.some(kernel => makeFederationApp({ kernel, identities, installation: installation.identity, events })),
        )

      return contributions
    }),
  })
