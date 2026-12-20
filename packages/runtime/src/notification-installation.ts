import { importIfInstalled } from '@notrecode/runtime-contracts/not-installed'
import { inAppChannel, NotificationInstallation } from '@notrecode/runtime-contracts/notifications'
import { Effect, Layer, Option, Schema } from 'effect'
import type { BuiltinPlugin } from './builtins.ts'
import type { NotrecodeConfig } from './config.ts'

/**
 * Every notification kind this build's producers declare, each with the one owner the center accepts it from. A producer
 * this build does not ship declares no kind: nothing will ever produce it here. The plugin index replaces this list with
 * each producer's manifest (plans/work/composition-from-profiles.md R6); a package the runtime does not depend on declares
 * its kinds on its built-in entry instead (`BuiltinPlugin.notificationKinds`).
 */
const producedNotificationKinds = async () => {
  const [web, budgets, harness, queue, shell, agents, health, reviews, goals, clients, questions, mail, workspace] = await Promise.all([
    importIfInstalled(() => import('@notrecode/web-auth/notification')),
    importIfInstalled(() => import('@notrecode/budgets/notification')),
    importIfInstalled(() => import('@notrecode/ai-accounts/notification')),
    importIfInstalled(() => import('@notrecode/integration-queue/notification')),
    importIfInstalled(() => import('@notrecode/tools-core/notification')),
    importIfInstalled(() => import('@notrecode/agent-runtimes/notification')),
    importIfInstalled(() => import('@notrecode/observability/notification')),
    importIfInstalled(() => import('@notrecode/reviews/notification')),
    importIfInstalled(() => import('@notrecode/goals/notification')),
    importIfInstalled(() => import('@notrecode/server-clients/notification')),
    importIfInstalled(() => import('@notrecode/agent-loop/notification')),
    importIfInstalled(() => import('@notrecode/agent-mail/notification')),
    importIfInstalled(() => import('@notrecode/workspace/notification')),
  ])
  return [
    ...(web === undefined ? [] : [{ kind: web.webAccessRequestKind, owner: { ...web.webAccessProducer, installation: null } }]),
    ...(budgets === undefined
      ? []
      : [
          { kind: budgets.budgetsThresholdKind, owner: { ...budgets.budgetsProducer, installation: null } },
          { kind: budgets.budgetsExceededKind, owner: { ...budgets.budgetsProducer, installation: null } },
        ]),
    ...(harness === undefined ? [] : [{ kind: harness.harnessUpdateAvailableKind, owner: { ...harness.harnessUpdateProducer, installation: null } }]),
    ...(queue?.queueNotificationKinds ?? []),
    ...(shell?.shellNotificationKinds ?? []),
    ...(agents?.agentRuntimeNotificationKinds ?? []),
    ...(health?.healthNotificationKinds ?? []),
    ...(reviews?.reviewNotificationKinds ?? []),
    ...(goals?.goalNotificationKinds ?? []),
    ...(clients?.serverClientNotificationKinds ?? []),
    ...(questions?.questionNotificationKinds ?? []),
    ...(questions?.routeNotificationKinds ?? []),
    ...(mail?.mailNotificationKinds ?? []),
    ...(workspace?.workspaceNotificationKinds ?? []),
  ]
}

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

/** The writers whose `@name` mentions reach the inbox: the comments plugin's `comments.add`, when this build ships it. */
const mentionWriters = async () => {
  const comments = await importIfInstalled(() => import('@notrecode/comments/mentions'))
  return comments === undefined ? [] : [comments.commentMentions]
}

/** The kinds this runtime registers with the center: its own producers', then those the built-in entries declare. */
export const installedNotificationKinds = async (catalog: ReadonlyArray<BuiltinPlugin>) => {
  const declared = await Promise.all(catalog.map(entry => entry.notificationKinds?.() ?? Promise.resolve([])))
  return [...(await producedNotificationKinds()), ...declared.flat()]
}

/** What the inbox and the router read about notifications from this runtime, against the configuration as it is now. */
export const notificationInstallationLayer = (options: {
  readonly currentConfig: Effect.Effect<NotrecodeConfig>
  readonly catalog: ReadonlyArray<BuiltinPlugin>
}) =>
  Layer.succeed(NotificationInstallation, {
    kinds: Effect.promise(() => installedNotificationKinds(options.catalog)),
    channels: Effect.map(options.currentConfig, installedChannels),
    mentionObservers: Effect.promise(mentionWriters),
  })
