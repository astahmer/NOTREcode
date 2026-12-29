import type { TransportClient } from '@notrecode/transport/client'
import { changeSignals } from '@notrecode/web-plugin/change-signals'
import { loadChunk } from '@notrecode/web-plugin/chunk-load'
import { KernelClient } from '@notrecode/web-plugin/client'
import { PhoneLook } from '@notrecode/web-plugin/phone-look'
import { Effect, Option, Schedule, Stream } from 'effect'
import { recording } from '../page-recorder.ts'
import { describeError } from '../errors.ts'
import { configContracts, followWebSettings } from '../web-settings.ts'
import { ShellMessage } from './shell-model.ts'

/** A read now, after every settings change and when a lost connection is back; a page without the config plugin reads nothing. */
const onConfig = <A>(read: (client: TransportClient, contracts: Effect.Success<typeof configContracts>) => Effect.Effect<A, unknown>) =>
  Stream.unwrap(
    configContracts.pipe(
      Effect.flatMap(contracts =>
        KernelClient.use(client =>
          Effect.succeed(
            Stream.concat(Stream.make(undefined), changeSignals({ settings: () => true })).pipe(
              Stream.mapEffect(() => read(client, contracts).pipe(Effect.option)),
              Stream.flatMap(answered => Option.match(answered, { onNone: () => Stream.empty, onSome: value => Stream.make(value) })),
            ),
          ),
        ),
      ),
    ),
  ).pipe(Stream.catch(() => Stream.empty))

/** Where Settings opens (`web.settingsOpensIn`), followed live. */
const settingsPlacement = followWebSettings(['web.settingsOpensIn']).pipe(
  Stream.map(([opensIn]) => ShellMessage.ReceivedSettingsPlacement({ opensIn: opensIn === 'overlay' ? 'overlay' : 'tab' })),
)

/** Whether a newer build reloads the page by itself (`web.reloadOnUpdate`), followed live. */
const reloadOnUpdate = followWebSettings(['web.reloadOnUpdate']).pipe(Stream.map(([on]) => ShellMessage.ReceivedReloadOnUpdate({ on: on === true })))

/**
 * `web.floatingPhoneLook`, followed live. The look's chunk loads before the shell draws its dock, so the bar never shows
 * without its rules; a load that failed keeps today's look. A browser that wore the look last loads it at once.
 */
const phoneLook = Stream.concat(
  Stream.suspend(() => (PhoneLook.remembered() ? Stream.make([true]) : Stream.empty)),
  followWebSettings(['web.floatingPhoneLook']),
).pipe(
  Stream.mapEffect(([on]) => PhoneLook.set(on === true)),
  Stream.map(on => ShellMessage.ReceivedPhoneLook({ on })),
)

/** Every plugin's settings and the modified keys, while Settings shows: what its search and Modified filter read. */
const settingsIndex = onConfig((client, contracts) =>
  Effect.all([client.invoke(contracts.configSchema, {}), client.invoke(contracts.configDiff, {})], { concurrency: 2 }).pipe(
    Effect.map(([schema, diff]) =>
      ShellMessage.ReceivedSettingsIndex({
        index: {
          plugins: schema.plugins.map(plugin => ({
            id: plugin.id,
            title: plugin.title ?? plugin.id,
            description: plugin.description,
            settings: plugin.settings.map(setting => ({ key: setting.key, description: setting.description })),
          })),
          modified: diff.groups.flatMap(group => group.settings.map(setting => setting.key)),
        },
      }),
    ),
  ),
)

/** Turn off auto-pair: one `config.set` of `webmcp.autoPair: false`, the config contracts loaded with it. */
const webmcpAutoPairOff = Stream.fromEffect(
  configContracts.pipe(
    Effect.flatMap(contracts => KernelClient.use(client => client.invoke(contracts.configSet, { key: 'webmcp.autoPair', value: false }))),
    Effect.as(ShellMessage.WebMcpAutoPairSaved({ error: '' })),
    Effect.catch(error =>
      Effect.succeed(
        ShellMessage.WebMcpAutoPairSaved({
          error: `${describeError(error)} Run \`notre config set webmcp.autoPair false\`.`,
        }),
      ),
    ),
  ),
)

const recorder = followWebSettings(['web.pageFreezeRecorder']).pipe(
  Stream.switchMap(([on]) =>
    recording(on !== false).pipe(
      Stream.mapEffect(input =>
        loadChunk(() => import('@notrecode/runtime-contracts/health')).pipe(
          Effect.flatMap(({ pageStall }) => KernelClient.use(client => client.invokeById(pageStall.id, input))),
          Effect.retry({ times: 2, schedule: Schedule.spaced('1 second') }),
          Effect.ignore,
        ),
      ),
      Stream.drain,
    ),
  ),
)

const pageStreams: ReadonlyArray<Stream.Stream<ShellMessage, never, KernelClient>> = [settingsPlacement, reloadOnUpdate, phoneLook, recorder]

/** The shell loads these after the page (`shell-subscriptions.ts`). */
export const settingsFollow = {
  /** The `web.*` settings the page follows that draw nothing on the first screen of a browser with today's look. */
  page: Stream.mergeAll(pageStreams, { concurrency: 'unbounded' }),
  index: settingsIndex,
  autoPairOff: webmcpAutoPairOff,
}
