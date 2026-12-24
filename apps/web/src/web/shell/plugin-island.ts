import { Component } from '@effect/ui'
import { Effect, Layer, Stream } from 'effect'
import { slotItemKey } from '@notrecode/docklayout'
import { EncodedOperations, type TransportClient } from '@notrecode/transport/client'
import { Connection, isNotExposed } from '@notrecode/web-plugin/client'
import type { IslandModule } from '@notrecode/web-plugin'
import { lendComposer } from '../views/composer-loan.ts'
import { KernelClient } from '../kernel-client.ts'
import type { ShellBodyRequirements } from './shell-layout.ts'

/**
 * The page's connection, telling `onRefused` of each call to the island's own contracts the transport refused as not
 * exposed to this page. A by-id call (`invokeById`, or one of an `encodedOperation`) is left out: an island reaches
 * another plugin's operation by id because that plugin may be off, and a server refuses an operation it does not serve
 * in the same words as one it does not expose, so its refusal says nothing about whether this person may see the item.
 */
export const reportingNotExposed = (options: { readonly client: TransportClient; readonly onRefused: () => void }): TransportClient => {
  const client = options.client
  const refused = (error: unknown) => (isNotExposed(error) ? Effect.sync(options.onRefused) : Effect.void)
  return Connection.derived({
    base: client,
    derived: {
      ...client,
      invoke: (operation, input, request) => {
        const answer = client.invoke(operation, input, request)
        return EncodedOperations.has(operation) ? answer : Effect.tapError(answer, refused)
      },
      stream: (operation, input, stream) => {
        const events = client.stream(operation, input, stream)
        return EncodedOperations.has(operation) ? events : Stream.tapError(events, error => refused(error))
      },
    },
  })
}

/**
 * A plugin's slot item whose read this page's credential is not exposed to (a guest's page, a narrowed token) has
 * nothing to show this person, and retrying cannot change that: the item leaves its slot until the next connection
 * registers it again, instead of drawing a refusal row in every thread's dock and header. A panel the person opened keeps
 * its refusal, and any other failure is still the item's own to show.
 */
const hiddenWhenNotExposed = <Events>(options: {
  readonly island: IslandModule<Events, ShellBodyRequirements>
  readonly hide: () => void
}): IslandModule<Events, ShellBodyRequirements> => ({
  ...options.island,
  component: options.island.component.pipe(
    Component.provide([
      Layer.effect(
        KernelClient,
        KernelClient.use(client => Effect.succeed(KernelClient.of(reportingNotExposed({ client, onRefused: options.hide })))),
      ),
    ]),
  ),
})

/**
 * A plugin's island module, from the page's generated loader (`web/plugin-islands.gen.ts`); an island the page does not
 * bundle says how to get it. A slot item's island also leaves its slot when what it reads is not exposed to this page.
 *
 * Here rather than in `plugin-contributions.ts`, which the page loads: the specifier lookup, its error message and the
 * refusal wrapper arrive with the first island opened, which is also the first moment either can run.
 */
export const pluginIsland = (options: {
  readonly entry: {
    readonly id: string
    readonly module: string
    readonly slot?: string | undefined
    /** A prebuilt island docklayout imported from the plugin's folder: the page's table is not asked. */
    readonly prebuilt?: IslandModule<unknown, ShellBodyRequirements> | undefined
  }
  readonly loaders: Readonly<Record<string, () => Promise<{ readonly default: IslandModule<unknown, ShellBodyRequirements> }>>>
  readonly registry: { readonly hideSlotItem: (key: string) => void }
}): Promise<IslandModule<unknown, ShellBodyRequirements>> => {
  lendComposer()
  const prebuilt = options.entry.prebuilt
  const load =
    prebuilt !== undefined
      ? () => Promise.resolve({ default: prebuilt })
      : Object.hasOwn(options.loaders, options.entry.module)
        ? options.loaders[options.entry.module]
        : undefined
  if (load === undefined)
    return Promise.reject(
      new Error(`Island ${options.entry.module} is not bundled; rebuild the web app with the plugin's UI export, or ship it prebuilt (Island.path)`),
    )
  const slot = options.entry.slot
  return load().then(module =>
    slot === undefined
      ? module.default
      : hiddenWhenNotExposed({ island: module.default, hide: () => options.registry.hideSlotItem(slotItemKey({ slot, id: options.entry.id })) }),
  )
}
