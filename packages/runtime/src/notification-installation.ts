import type { BridgedCall, PluginDeclarations } from '@notrecode/plugin-host'
import { NotificationKindData } from '@notrecode/runtime-contracts/notification-kind-data'
import { importIfInstalled } from '@notrecode/runtime-contracts/not-installed'
import {
  inAppChannel,
  NotificationInstallation,
  NotificationKinds,
  NotificationSeverity,
  type ProducedNotificationKind,
} from '@notrecode/runtime-contracts/notifications'
import { Effect, Layer, Option, Ref, Schema } from 'effect'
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
 * The kinds this runtime registers with the center: exactly those the catalog's entries declare (`notificationKinds`),
 * sorted by the title a settings surface shows and then by id. The runtime keeps no list of producers of its own (M62): a
 * list here named the packages it knew, so a kind declared anywhere else (the disk watcher's, a relayed device login's)
 * was refused by the center and missing from Notification rules. The catalog's own order is not a declaration: it moved
 * when an entry moved between packages, which reordered a person's rules page. The plain string comparison keeps the order
 * the same on every host, where a locale-aware one would not. An entry whose package this build does not ship declares
 * nothing; any other failure still rejects.
 */
export const installedNotificationKinds = async (catalog: ReadonlyArray<BuiltinPlugin>): Promise<ReadonlyArray<ProducedNotificationKind>> => {
  const declared = await Promise.all(catalog.map(entry => importIfInstalled(() => entry.notificationKinds?.() ?? Promise.resolve([]))))
  const byTitle = (left: ProducedNotificationKind, right: ProducedNotificationKind) => {
    if (left.kind.title !== right.kind.title) return left.kind.title < right.kind.title ? -1 : 1
    return left.kind.id === right.kind.id ? 0 : left.kind.id < right.kind.id ? -1 : 1
  }
  return declared.flatMap(kinds => kinds ?? []).sort(byTitle)
}

/**
 * The entries whose kinds this runtime registers: the host's catalog, then each distribution entry the host dropped, and
 * a host entry that replaces a distribution one without declaring kinds keeps the distribution's declaration. A host that
 * drops or replaces an entry to compose that plugin its own way (a test harness, an embedder) still runs the producer,
 * and the runtime's old list kept registering its kinds; that must not make the center refuse them.
 */
const declaringEntries = (options: { readonly catalog: ReadonlyArray<BuiltinPlugin>; readonly distribution?: ReadonlyArray<BuiltinPlugin> }) => {
  const own = new Map((options.distribution ?? []).map(entry => [entry.id, entry]))
  const listed = new Set(options.catalog.map(entry => entry.id))
  const hosted = options.catalog.map(entry => {
    const declared = entry.notificationKinds ?? own.get(entry.id)?.notificationKinds
    return declared === undefined ? entry : { ...entry, notificationKinds: declared }
  })
  return [...hosted, ...(options.distribution ?? []).filter(entry => !listed.has(entry.id))]
}

/** A plugin file's declaration, as far as the center relies on it: the kind `NotificationKinds.define` returned, and its owner. */
const isDeclaredKind = (value: unknown): value is ProducedNotificationKind => {
  if (typeof value !== 'object' || value === null || !('kind' in value) || !('owner' in value)) return false
  const { kind, owner } = value
  if (typeof kind !== 'object' || kind === null || typeof owner !== 'object' || owner === null) return false
  return (
    'id' in kind &&
    typeof kind.id === 'string' &&
    'title' in kind &&
    typeof kind.title === 'string' &&
    'version' in kind &&
    Number.isInteger(kind.version) &&
    'payload' in kind &&
    Schema.isSchema(kind.payload) &&
    'severity' in kind &&
    Schema.is(NotificationSeverity)(kind.severity) &&
    'producer' in kind &&
    typeof kind.producer === 'string' &&
    'definition' in kind &&
    typeof kind.definition === 'object' &&
    'id' in owner &&
    typeof owner.id === 'string' &&
    'kind' in owner &&
    typeof owner.kind === 'string' &&
    'installation' in owner &&
    owner.installation === null
  )
}

/** The payload of a kind written as data: a manifest holds no schema, so any JSON object. */
const dataPayload = Schema.Record(Schema.String, Schema.Json)

/**
 * A kind a manifest declares as data (M69), as the kind its plugin produces: the producer and the owner are the plugin's
 * own service, so nothing in the data can name another one.
 */
const fromData = (plugin: string, data: NotificationKindData): ProducedNotificationKind => ({
  kind: NotificationKinds.define({
    id: data.id,
    title: data.title,
    version: data.version ?? 1,
    producer: plugin,
    severity: data.severity,
    payload: dataPayload,
    ...(data.look === undefined ? {} : { look: data.look }),
  }),
  owner: { id: plugin, kind: 'service', installation: null },
})

const isKindData = Schema.is(NotificationKindData)

/**
 * Checks the kinds one plugin file declares (M65). The file is a producer like a built-in entry, with less standing: its
 * kinds are its own (published as `<plugin>`, ids under `<plugin>.`), and none takes an id a built-in declares. A plugin
 * whose code runs isolated or in another language declares them as data from its manifest (M69), under the same rules. Anything
 * else is refused here, so the file does not load, instead of reaching the inbox, whose setup refuses a conflicting
 * registration by failing, which would serve the generation without the center.
 */
const acceptPluginFileKinds = (request: {
  readonly plugin: string
  readonly value: unknown
  readonly builtin: ReadonlyArray<ProducedNotificationKind>
}): Effect.Effect<ReadonlyArray<ProducedNotificationKind>, { readonly reason: string }> => {
  const refuse = (reason: string) => Effect.fail({ reason })
  if (!Array.isArray(request.value)) return refuse('must be an array of { kind: NotificationKinds.define(…), owner } or { id, title, severity }')
  const taken = new Map(request.builtin.map(entry => [entry.kind.id, entry.kind.producer]))
  const kept = new Map<string, ProducedNotificationKind>()
  const values: ReadonlyArray<unknown> = request.value
  for (const value of values) {
    // A kind as data is a fresh definition each time, so the same id and version twice is a second declaration of it.
    const data = isKindData(value)
    const entry = data ? fromData(request.plugin, value) : value
    if (!isDeclaredKind(entry))
      return refuse(
        'each entry is { kind: NotificationKinds.define(…), owner: { id, kind, installation: null } }, or, from a manifest, { id, title, severity: blocking|failed|ready|info, version? }',
      )
    const { kind, owner } = entry
    // The center lets whoever matches the owner's id and kind publish the kind: a human or agent owner would let a
    // person (or an agent) named like the plugin publish it, so the owner is the plugin's own service, as for a built-in.
    if (kind.producer !== request.plugin || owner.id !== request.plugin || owner.kind !== 'service')
      return refuse(
        `${kind.id} names producer ${kind.producer} and owner ${owner.kind}:${owner.id}; a plugin file declares the kinds it publishes itself, as service:${request.plugin}`,
      )
    if (!kind.id.startsWith(`${request.plugin}.`)) return refuse(`${kind.id} must start with "${request.plugin}.", the plugin's own id`)
    const builtin = taken.get(kind.id)
    if (builtin !== undefined) return refuse(`${kind.id} is already declared by the built-in ${builtin}`)
    const key = `${kind.id}@${kind.version}`
    const same = kept.get(key)
    if (same !== undefined && (data || same.kind.definition !== kind.definition)) return refuse(`${key} is declared twice`)
    kept.set(key, entry)
  }
  return Effect.succeed([...kept.values()])
}

/** The producer-scoped fields of a `notify.*` call, as far as `bridgedNotify` reads them; the center validates the rest. */
const PublishedKind = Schema.Struct({ producer: Schema.String, kind: Schema.String, kindVersion: Schema.optionalKey(Schema.Number) })
const ReconciledKinds = Schema.Struct({
  scope: Schema.Struct({ producer: Schema.String, kinds: Schema.Array(Schema.String) }),
  events: Schema.Array(PublishedKind),
})

/**
 * Whose call a `notify.*` call from an isolated plugin is (M73, D172). The plugin's code runs in its own process, so it
 * cannot publish as itself the way a trusted producer does (`withInvocation` as `service:<plugin>`): its calls cross the
 * bridge as its caller, whom the center refuses as the producer. The host runs one as the plugin's service only when it
 * publishes, resolves or reconciles kinds its file declared, under its own id and at a declared version; any other
 * `notify.*` call is refused with why. Every other operation stays its caller's. The grant must still list the operation.
 */
const bridgedNotify = (request: {
  readonly plugin: string
  readonly declared: unknown
  readonly operationId: string
  readonly input: Schema.Json
}): BridgedCall => {
  if (!request.operationId.startsWith('notify.')) return { _tag: 'AsCaller' }
  // SAFETY: `declared` is what `accept` below returned for this plugin (`acceptPluginFileKinds`, an array of produced kinds);
  // the host only carries it back here, so an array is that array.
  const kinds = Array.isArray(request.declared) ? (request.declared as ReadonlyArray<ProducedNotificationKind>) : []
  const own = (kind: string, version?: number) =>
    kinds.some(each => each.kind.id === kind && each.kind.producer === request.plugin && (version === undefined || each.kind.version === version))
  const refused = (what: string): BridgedCall => ({
    _tag: 'Refused',
    reason: `${request.plugin} runs isolated and may raise only the notification kinds it declares, as itself: ${what}`,
    hint: `Declare the kind in ${request.plugin}'s notrecode.plugin.json "notifications" ({ id: "${request.plugin}.…", title, severity }), reinstall it, and publish it with producer "${request.plugin}".`,
  })
  const ownEvent = (event: typeof PublishedKind.Type) =>
    event.producer !== request.plugin
      ? refused(`${event.kind} names the producer ${event.producer}`)
      : own(event.kind, event.kindVersion)
        ? undefined
        : refused(`${event.kind}${event.kindVersion === undefined ? '' : `@${event.kindVersion}`} is not among the kinds its manifest declares`)
  switch (request.operationId) {
    case 'notify.publish':
    case 'notify.resolve': {
      const event = Schema.decodeUnknownOption(PublishedKind)(request.input)
      if (Option.isNone(event)) return refused(`its ${request.operationId} names no producer and kind`)
      return ownEvent(event.value) ?? { _tag: 'AsPlugin' }
    }
    case 'notify.reconcile': {
      const snapshot = Schema.decodeUnknownOption(ReconciledKinds)(request.input)
      if (Option.isNone(snapshot)) return refused('its notify.reconcile names no producer and kinds')
      const { scope, events } = snapshot.value
      if (scope.producer !== request.plugin) return refused(`its snapshot names the producer ${scope.producer}`)
      const stranger = scope.kinds.find(kind => !own(kind))
      if (stranger !== undefined) return refused(`${stranger} is not among the kinds its manifest declares`)
      for (const event of events) {
        const refusal = ownEvent(event)
        if (refusal !== undefined) return refusal
      }
      return { _tag: 'AsPlugin' }
    }
    default:
      return refused(`${request.operationId} is a receiver's operation, not a producer's`)
  }
}

/**
 * The kinds the plugin files a generation serves declare, beside the built-in ones (M65): the plugin host hands each
 * file's `notificationKinds` export to `accept` when it imports it, and the set of the files it is about to serve to
 * `compose` before each generation, which the inbox and the router then read like any other kind. A file taken out (or
 * switched off) is not in the next set, so its kinds go with it.
 */
const makePluginFileKinds = (options: { readonly builtin: Effect.Effect<ReadonlyArray<ProducedNotificationKind>> }) =>
  Effect.map(Ref.make<ReadonlyArray<ProducedNotificationKind>>([]), composed => {
    const declarations: PluginDeclarations = {
      export: 'notificationKinds',
      accept: request => Effect.flatMap(options.builtin, builtin => acceptPluginFileKinds({ plugin: request.plugin, value: request.value, builtin })),
      // SAFETY: each declared value is what `accept` above returned for its file (`acceptPluginFileKinds`, an array of
      // produced kinds); the host only carries it back here.
      compose: declared =>
        Ref.set(
          composed,
          declared.flatMap(each => each as ReadonlyArray<ProducedNotificationKind>),
        ),
      bridged: bridgedNotify,
    }
    return { kinds: Ref.get(composed), declarations }
  })

/**
 * Where the kinds the center registers come from beyond the build's own list (M62, M65, M73): the entries whose kinds a
 * host's catalog declares, and the plugin files' declarations with the isolated plugins' `notify.*` calls they allow.
 */
export class KindDeclarations {
  static readonly declaringEntries = declaringEntries
  static readonly acceptPluginFileKinds = acceptPluginFileKinds
  static readonly bridgedNotify = bridgedNotify
  static readonly makePluginFileKinds = makePluginFileKinds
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
  /** The kinds the plugin files of the generation being built declare (`makePluginFileKinds`), after the built-ins'. */
  readonly pluginFiles?: Effect.Effect<ReadonlyArray<ProducedNotificationKind>>
}) => {
  const enabled = Effect.map(options.currentConfig, config => enabledBuiltinIds({ builtins: options.catalog, config }))
  const entries = declaringEntries(options)
  const builtin = Effect.flatMap(enabled, on =>
    Effect.promise(() => installedNotificationKinds(entries.filter(entry => entry.people !== true || on.has(entry.id)))),
  )
  const pluginFiles = options.pluginFiles ?? Effect.succeed([])
  return Layer.succeed(NotificationInstallation, {
    kinds: Effect.zipWith(builtin, pluginFiles, (own, files) => [...own, ...files]),
    channels: Effect.map(options.currentConfig, installedChannels),
    mentionObservers: Effect.flatMap(enabled, on => Effect.promise(() => mentionWriters(on))),
  })
}
