import type { TransportClient } from '@notrecode/transport/client'
import { changeSignals } from '@notrecode/web-plugin/change-signals'
import { loadChunk } from '@notrecode/web-plugin/chunk-load'
import { KernelClient } from '@notrecode/web-plugin/client'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { Density } from '@notrecode/web-plugin/density'
import { HiddenParts } from '@notrecode/web-plugin/hidden-parts'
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

/** Whether a device that kept no open or fold starts the context column folded (`web.contextColumnStartsFolded`), followed live. */
const contextColumnStartsFolded = followWebSettings(['web.contextColumnStartsFolded']).pipe(
  Stream.map(([folded]) => ShellMessage.ReceivedContextColumnStartsFolded({ folded: folded === true })),
)

/** Where the left rail draws (`web.railPlace`), followed live: `column` unless the setting says `sidebar`. */
const railPlace = followWebSettings(['web.railPlace']).pipe(
  Stream.map(([place]) => ShellMessage.ReceivedRailPlace({ place: place === 'sidebar' ? 'sidebar' : 'column' })),
)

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

/** `web.density`, followed live: a browser wears the density it drew last before the first read answers. */
const density = Stream.concat(
  Stream.suspend(() => Stream.make([Density.remembered()])),
  followWebSettings(['web.density']),
).pipe(
  Stream.mapEffect(([value]) => Density.follow(Density.decode(value))),
  Stream.drain,
)

/**
 * `web.clockStyle`, followed live: the formatter takes the style first, then the page is sent it, so its clock times are
 * drawn again in the new form. A page that has not read the setting yet draws `9:05`, today's form.
 */
const clockStyle = followWebSettings(['web.clockStyle']).pipe(
  Stream.mapEffect(([value]) => {
    const style = TextKit.clockStyleOf(value)
    return Effect.sync(() => {
      TextKit.setClockStyle(style)
      return ShellMessage.ReceivedClockStyle({ style })
    })
  }),
)

/** `web.hiddenParts`, followed live: a browser hides what it hid last before the first read answers. */
const hiddenParts = Stream.concat(
  Stream.suspend(() => Stream.make([HiddenParts.remembered()])),
  followWebSettings(['web.hiddenParts']),
).pipe(
  Stream.mapEffect(([value]) => HiddenParts.set(Option.getOrElse(HiddenParts.decode(value), () => []))),
  Stream.drain,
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

const pageStreams: ReadonlyArray<Stream.Stream<ShellMessage, never, KernelClient>> = [
  settingsPlacement,
  reloadOnUpdate,
  contextColumnStartsFolded,
  railPlace,
  phoneLook,
  density,
  clockStyle,
  hiddenParts,
  recorder,
]

/** The shell loads these after the page (`shell-subscriptions.ts`). */
export const settingsFollow = {
  /** The `web.*` settings the page follows that draw nothing on the first screen of a browser with today's look. */
  page: Stream.mergeAll(pageStreams, { concurrency: 'unbounded' }),
  index: settingsIndex,
  autoPairOff: webmcpAutoPairOff,
}
