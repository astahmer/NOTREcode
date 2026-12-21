import { importIfInstalled } from '@notrecode/runtime-contracts/not-installed'
import { inAppChannel, NotificationInstallation, type ProducedNotificationKind } from '@notrecode/runtime-contracts/notifications'
import { Effect, Layer, Option, Schema } from 'effect'
import { type BuiltinPlugin, enabledBuiltinIds } from './builtins.ts'
import type { NotrecodeConfig } from './config.ts'

/** The inbox's stored config, as far as this reads it: whether Web Push is configured. */
const InboxWebPush = Schema.Struct({ webPush: Schema.optionalKey(Schema.Unknown), email: Schema.optionalKey(Schema.Unknown) })

/**
 * The channels this installation can actually dispatch to: the in-app record always, the OS popup when notification-os is
 * on (the one desktop delivery system), web push when the inbox holds a VAPID key, and email when it names an SMTP relay
 * (opt-in per kind: the router keeps it off until a person turns it on). A channel is a capability, so the
 * router never decides one the installation did not install; an explicit `channels` list in the routing config wins.
 */
const installedChannels = (config: NotrecodeConfig): ReadonlyArray<string> => {
  const inbox = Option.getOrUndefined(Schema.decodeUnknownOption(InboxWebPush)(config.plugins.builtin.inbox?.config ?? {}))
  const desktop = config.plugins.builtin['notification-os']?.enabled === true
  return [...(desktop ? ['desktop'] : []), ...(inbox?.webPush === undefined ? [] : ['push']), ...(inbox?.email === undefined ? [] : ['email']), inAppChannel]
}

/**
 * The writers whose `@name` mentions reach the inbox: the comments plugin's `comments.add`, when this build ships it and
 * the configuration loads it. Off (a solo home), its module is never imported, so a solo boot evaluates no comments code
 * (M55); the inbox reads this again at every generation's setup, against the configuration that generation is built for.
 */
const mentionWriters = async (enabled: ReadonlySet<string>) => {
  if (!enabled.has('comments')) return []
  const comments = await importIfInstalled(() => import('@notrecode/comments/mentions'))
  return comments === undefined ? [] : [comments.commentMentions]
}

/**
 * The kinds this runtime registers with the center: exactly those the catalog's entries declare (`notificationKinds`), in
 * catalog order. The runtime keeps no list of producers of its own (M62): a list here named the packages it knew, so a
 * kind declared anywhere else (the disk watcher's, a relayed device login's) was refused by the center and missing from
 * Notification rules. An entry whose package this build does not ship declares nothing; any other failure still rejects.
 */
export const installedNotificationKinds = async (catalog: ReadonlyArray<BuiltinPlugin>): Promise<ReadonlyArray<ProducedNotificationKind>> => {
  const declared = await Promise.all(catalog.map(entry => importIfInstalled(() => entry.notificationKinds?.() ?? Promise.resolve([]))))
  return declared.flatMap(kinds => kinds ?? [])
}

/**
 * The entries whose kinds this runtime registers: the host's catalog, then each distribution entry the host dropped, and
 * a host entry that replaces a distribution one without declaring kinds keeps the distribution's declaration. A host that
 * drops or replaces an entry to compose that plugin its own way (a test harness, an embedder) still runs the producer,
 * and the runtime's old list kept registering its kinds; that must not make the center refuse them.
 */
export const declaringEntries = (options: { readonly catalog: ReadonlyArray<BuiltinPlugin>; readonly distribution?: ReadonlyArray<BuiltinPlugin> }) => {
  const own = new Map((options.distribution ?? []).map(entry => [entry.id, entry]))
  const listed = new Set(options.catalog.map(entry => entry.id))
  const hosted = options.catalog.map(entry => {
    const declared = entry.notificationKinds ?? own.get(entry.id)?.notificationKinds
    return declared === undefined ? entry : { ...entry, notificationKinds: declared }
  })
  return [...hosted, ...(options.distribution ?? []).filter(entry => !listed.has(entry.id))]
}

/**
 * What the inbox and the router read about notifications from this runtime, against the configuration as it is now. A
 * people built-in the configuration leaves off (D95) declares no kind and observes no mention: its notification module
 * is imported only once sharing loads it, so a solo boot evaluates none of it (M55). Every other entry declares its
 * kinds whether it is on or not, as before: a person sets Focus for a producer before turning it on.
 */
export const notificationInstallationLayer = (options: {
  readonly currentConfig: Effect.Effect<NotrecodeConfig>
  readonly catalog: ReadonlyArray<BuiltinPlugin>
  /** The build's own entries before the host's changes (`declaringEntries`). */
  readonly distribution?: ReadonlyArray<BuiltinPlugin>
}) => {
  const enabled = Effect.map(options.currentConfig, config => enabledBuiltinIds({ builtins: options.catalog, config }))
  const entries = declaringEntries(options)
  return Layer.succeed(NotificationInstallation, {
    kinds: Effect.flatMap(enabled, on => Effect.promise(() => installedNotificationKinds(entries.filter(entry => entry.people !== true || on.has(entry.id))))),
    channels: Effect.map(options.currentConfig, installedChannels),
    mentionObservers: Effect.flatMap(enabled, on => Effect.promise(() => mentionWriters(on))),
  })
}
