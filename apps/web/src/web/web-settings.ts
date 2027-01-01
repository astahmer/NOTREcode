import type { TransportClient } from '@notrecode/transport/client'
import { loadChunk } from '@notrecode/web-plugin/chunk-load'
import { changeSignals } from '@notrecode/web-plugin/change-signals'
import { KernelClient } from '@notrecode/web-plugin/client'
import { followRead } from '@notrecode/web-plugin/followed-reads'
import { pageSettings } from '@notrecode/web-plugin/page-settings'
import { readThreadSettings } from '@notrecode/web-plugin/setting-reads'
import { Effect, Fiber, type Schema, Stream, SubscriptionRef } from 'effect'

/** The `web.*` settings by key, as `config.get { plugin: 'web' }` answers them (an unset one carries its default). */
type WebSettings = ReadonlyMap<string, Schema.Json>

/** The config plugin's contracts, loaded after the page. */
export const configContracts = loadChunk(() => import('@notrecode/config/contracts'))

/**
 * Opening 3 threads read `config.get` 24 times (17 duplicates): each view asked again for a setting nobody changed. The
 * page's views share each setting's answer until a `config.changes` event or a setting write; a page whose contracts
 * did not load reads each as before.
 */
export const followSettingReads = (client: TransportClient) =>
  configContracts.pipe(
    Effect.flatMap(contracts =>
      Effect.andThen(
        followRead({ client, follow: { read: contracts.configGet.id, changes: contracts.configChanges.id, writes: 'config.' } }),
        followRead({ client, follow: { read: contracts.configValues.id, changes: contracts.configChanges.id, writes: 'config.' } }),
      ),
    ),
    Effect.ignore,
  )

/**
 * One read now, one after each `web.*` change and one when the plugins are reloaded: a preset, a pack or an edited file
 * writes the configuration whole and announces no key. Another plugin's announced setting reads nothing.
 */
const follow = (client: TransportClient): Stream.Stream<WebSettings> =>
  Stream.unwrap(
    configContracts.pipe(
      Effect.map(contracts => {
        // The values the page draws, and nothing of where each came from: one `config.values` for every `web.*` setting.
        const read = client.invoke(contracts.configValues, {}).pipe(Effect.map((result): WebSettings => new Map(Object.entries(result.values))))
        const webChanges = changeSignals({ settings: key => key.startsWith('web.'), reloads: true }).pipe(Stream.provideService(KernelClient, client))
        // A failed read keeps the last values.
        return Stream.concat(Stream.make(undefined), webChanges).pipe(Stream.flatMap(() => Stream.fromEffect(read).pipe(Stream.catch(() => Stream.empty))))
      }),
    ),
  ).pipe(Stream.catch(() => Stream.empty))

interface Follower {
  /** The last values read; `undefined` before the first answer. */
  readonly values: SubscriptionRef.SubscriptionRef<WebSettings | undefined>
  following: number
  fiber: Fiber.Fiber<void> | undefined
}

// The page's settings follower, per connection: the first island to follow starts it, a later one gets the last values
// without a read, and it stops when the last one leaves. Hand-rolled over `SubscriptionRef`, which the transport client
// already ships: `Stream.share` cost the initial chunks 2.5 kB gz.
const followers = new WeakMap<TransportClient, Follower>()

const followerOf = (client: TransportClient) =>
  Effect.suspend(() => {
    const known = followers.get(client)
    if (known !== undefined) return Effect.succeed(known)
    return Effect.map(SubscriptionRef.make<WebSettings | undefined>(undefined), values => {
      const follower = followers.get(client) ?? { values, following: 0, fiber: undefined }
      followers.set(client, follower)
      return follower
    })
  })

const shared = (client: TransportClient): Stream.Stream<WebSettings> =>
  Stream.unwrap(
    Effect.uninterruptible(
      Effect.gen(function* () {
        const follower = yield* followerOf(client)
        follower.following += 1
        follower.fiber ??= yield* Effect.forkDetach(
          Stream.runForEach(follow(client), settings => SubscriptionRef.set(follower.values, settings)),
          { uninterruptible: false },
        )
        yield* Effect.addFinalizer(() =>
          Effect.suspend(() => {
            follower.following -= 1
            const fiber = follower.fiber
            if (follower.following > 0 || fiber === undefined) return Effect.void
            follower.fiber = undefined
            return Fiber.interrupt(fiber)
          }),
        )

        return SubscriptionRef.changes(follower.values).pipe(Stream.filter(settings => settings !== undefined))
      }),
    ),
  )

const sameJson = (left: Schema.Json | undefined, right: Schema.Json | undefined) => JSON.stringify(left) === JSON.stringify(right)

/**
 * The values of `keys` now and after each change to one of them; a page without the config plugin gets nothing, so each
 * follower keeps its defaults.
 */
export const followWebSettings = (keys: ReadonlyArray<string>): Stream.Stream<ReadonlyArray<Schema.Json | undefined>, never, KernelClient> =>
  Stream.unwrap(KernelClient.use(client => Effect.succeed(shared(client)))).pipe(
    Stream.map(settings => keys.map(key => settings.get(key))),
    Stream.changesWith((left, right) => left.every((value, index) => sameJson(value, right[index]))),
  )

// What a plugin's panel reads of the same settings (`@notrecode/web-plugin/page-settings`): the `web.*` values it follows,
// and one thread's setting (a thread's model route) as Settings stores it. A plugin may not depend on `config`
// (`config → plugin-manager → threads` is a cycle), and the panel moves into `plugins/threads` (`4f-panel`).
// Where a settings value came from is not a value: `threadSets` alone reads the setting itself.
const threadSetting = (options: { readonly thread: string; readonly key: string }) =>
  configContracts.pipe(
    Effect.flatMap(contracts => KernelClient.use(client => client.invoke(contracts.configGet, { thread: options.thread, key: options.key }))),
    Effect.map(result => result.settings[0]),
  )

pageSettings.provide({
  follow: followWebSettings,
  thread: options => readThreadSettings(options.thread, [options.key]).pipe(Effect.map(([value]) => value)),
  threadSets: options => Effect.map(threadSetting(options), setting => setting?.source === 'thread'),
  setThread: options =>
    configContracts.pipe(
      Effect.flatMap(contracts =>
        KernelClient.use(client => client.invoke(contracts.configSet, { key: options.key, scope: 'thread', thread: options.thread, value: options.value })),
      ),
      Effect.asVoid,
    ),
  unsetThread: options =>
    configContracts.pipe(
      Effect.flatMap(contracts =>
        KernelClient.use(client => client.invoke(contracts.configUnset, { key: options.key, scope: 'thread', thread: options.thread })),
      ),
      Effect.asVoid,
    ),
  setInstallation: options =>
    configContracts.pipe(
      Effect.flatMap(contracts => KernelClient.use(client => client.invoke(contracts.configSet, { key: options.key, value: options.value }))),
      Effect.asVoid,
    ),
  unsetInstallation: options =>
    configContracts.pipe(
      Effect.flatMap(contracts => KernelClient.use(client => client.invoke(contracts.configUnset, { key: options.key }))),
      Effect.asVoid,
    ),
})
