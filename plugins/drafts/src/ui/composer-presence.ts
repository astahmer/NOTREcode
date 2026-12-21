import { encodedOperation } from '@notrecode/transport/client'
import { Effect, Option, Schema, Stream } from 'effect'
import { shouldShare, type SharedPresence } from './composer-cursors.ts'
import type { ComposerReports, SharedComposerClient } from './shared-composer.ts'
import type { DraftField } from './draft-field.ts'

/**
 * The gate between the thread composer and the shared-draft binder (plan invite-collab C7/H1): it follows
 * `presence.changed` until two people watch the thread, and only then loads the binder — with the sync code and Yjs. Until
 * that answer the field is the page's own local composer, and a server without presence never loads the binder (with
 * `composer: 'off'` the plugin contributes no binder item at all).
 *
 * Presence is optional for drafts, so its answer is read by id and decoded here rather than imported from the presence
 * plugin: a server without it leaves the field local.
 */

const PresenceAnswer = Schema.Struct({
  watchers: Schema.Array(
    Schema.Struct({
      participant: Schema.String,
      kind: Schema.String,
      name: Schema.NullOr(Schema.String),
      stale: Schema.Boolean,
      invisible: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  /** This page's person as `watchers` names them: on a thread another installation hosts, that installation's key for them. */
  you: Schema.optionalKey(Schema.String),
})

/** Retry interval when presence itself fails (a server without the plugin, a lost grant): still worth checking again. */
const retryMillis = 5_000

const presenceChanged = encodedOperation('presence.changed', 'subscription')

const followPresence = (client: SharedComposerClient, thread: string): Stream.Stream<SharedPresence, unknown> =>
  client.stream(presenceChanged, { thread }).pipe(Stream.mapEffect(answer => Schema.decodeUnknownEffect(PresenceAnswer)(answer)))

/** Follows presence until two people watch the thread, then answers the view that bound it (its names label carets). */
const waitForCompany = Effect.fn('for company wait')(function* (options: {
  readonly presenceOf: (thread: string) => Stream.Stream<SharedPresence, unknown>
  readonly threadId: string
  readonly self: string
}) {
  while (true) {
    const company = yield* options.presenceOf(options.threadId).pipe(
      Stream.filter(answer => shouldShare(answer.watchers, answer.you ?? options.self)),
      Stream.runHead,
      // Presence is a hint: any failure (absent plugin, lost read) leaves the field local and follows again later.
      Effect.catch(() => Effect.succeed(Option.none<SharedPresence>())),
    )
    if (Option.isSome(company)) return company.value
    yield* Effect.sleep(retryMillis)
  }
})

/**
 * Follows presence until the person turns Invisible (M75): a shared field would still show them to the others, through
 * their caret and every keystroke, so the field goes back to being the page's own.
 */
const waitForInvisible = Effect.fn('for invisible wait')(function* (options: {
  readonly presenceOf: (thread: string) => Stream.Stream<SharedPresence, unknown>
  readonly threadId: string
  readonly self: string
}) {
  while (true) {
    const hidden = yield* options.presenceOf(options.threadId).pipe(
      Stream.filter(answer => answer.watchers.some(watcher => watcher.participant === (answer.you ?? options.self) && watcher.invisible === true)),
      Stream.runHead,
      // A lost read proves nothing either way: the field stays shared and presence is followed again later.
      Effect.catch(() => Effect.succeed(Option.none<SharedPresence>())),
    )
    if (Option.isSome(hidden)) return
    yield* Effect.sleep(retryMillis)
  }
})

export interface BindWhenSharedOptions {
  readonly client: SharedComposerClient
  readonly threadId: string
  readonly field: DraftField
  /** The caret container; the binder finds it next to the field when omitted. */
  readonly container?: HTMLElement | null | undefined
  readonly report: ComposerReports
  /** Test seam; defaults to `presence.changed` on the client. */
  readonly presenceOf?: (thread: string) => Stream.Stream<SharedPresence, unknown>
  readonly session?: string
  /** Test seam: where the shown states are kept, the browser's storage by default. */
  readonly storage?: Storage
}

/**
 * Waits for a second person in the thread, then hands the field to the binder for as long as it is mounted and the
 * person stays visible: going Invisible unbinds it and waits for company again. Never succeeds: the composer is the
 * page's for the thread's lifetime.
 */
export const bindWhenShared = Effect.fn('bind when shared')(function* (options: BindWhenSharedOptions) {
  const presenceOf = options.presenceOf ?? ((thread: string) => followPresence(options.client, thread))
  const self = options.client.participant.id
  while (true) {
    const company = yield* waitForCompany({ presenceOf, threadId: options.threadId, self })
    const { bindSharedComposer } = yield* Effect.promise(() => import('./shared-composer.ts'))
    yield* Effect.raceFirst(
      // Its own scope: the binder's release (overlay, listeners, the caret it showed) runs when Invisible wins the race.
      Effect.scoped(
        bindSharedComposer({
          client: options.client,
          threadId: options.threadId,
          field: options.field,
          container: options.container,
          report: options.report,
          session: options.session,
          storage: options.storage,
          company,
        }),
      ),
      waitForInvisible({ presenceOf, threadId: options.threadId, self }),
    )
  }
})
