import { encodedOperation, type TransportClient } from '@notrecode/transport/client'
import { isNotExposed } from '@notrecode/web-plugin/client'
import { pageCode } from '@notrecode/web-plugin/page-part'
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

/** Retry interval when following presence fails (a dropped connection, a server restart, a lost grant). */
const retryMillis = 5_000

const unknownOperation = Schema.is(
  Schema.Union([Schema.Struct({ kind: Schema.Literal('UnknownOperation') }), Schema.Struct({ _tag: Schema.Literal('UnknownOperation') })]),
)

/**
 * The server has no `presence.changed` for this page in this generation: its plugin is off, which a served page hears as
 * an operation that is not exposed. Only a new generation can add it.
 */
const presenceMissing = (error: unknown): boolean => unknownOperation(error) || isNotExposed(error)

/** The page's client as the gate uses it: presence follows, and the kernel generations that may register presence. */
export type PresenceGateClient = SharedComposerClient & Pick<TransportClient, 'generations'>

const presenceChanged = encodedOperation('presence.changed', 'subscription')

const followPresence = (client: SharedComposerClient, thread: string): Stream.Stream<SharedPresence, unknown> =>
  client.stream(presenceChanged, { thread }).pipe(Stream.mapEffect(answer => Schema.decodeUnknownEffect(PresenceAnswer)(answer)))

/**
 * How long before presence is worth following again: a lost read after the retry interval; a generation without presence
 * at the next one. The first element is the generation that just answered, the next the first that may register presence.
 */
const untilWorthFollowing = Effect.fn('presence worth following')(function* (options: {
  readonly missing: boolean
  readonly generations: Stream.Stream<unknown>
}) {
  if (options.missing) yield* options.generations.pipe(Stream.drop(1), Stream.runHead)
  else yield* Effect.sleep(retryMillis)
})

/** Follows presence until two people watch the thread, then answers the view that bound it (its names label carets). */
const waitForCompany = Effect.fn('for company wait')(function* (options: {
  readonly presenceOf: (thread: string) => Stream.Stream<SharedPresence, unknown>
  readonly generations: Stream.Stream<unknown>
  readonly threadId: string
  readonly self: string
}) {
  while (true) {
    const outcome = yield* options.presenceOf(options.threadId).pipe(
      Stream.filter(answer => shouldShare(answer.watchers, answer.you ?? options.self)),
      Stream.runHead,
      Effect.map(company => ({ company, missing: false })),
      // Presence is a hint: any failure leaves the field local and follows again later.
      Effect.catch(error => Effect.succeed({ company: Option.none<SharedPresence>(), missing: presenceMissing(error) })),
    )
    if (Option.isSome(outcome.company)) return outcome.company.value
    yield* untilWorthFollowing({ missing: outcome.missing, generations: options.generations })
  }
})

/**
 * Follows presence until the person turns Invisible (M75): a shared field would still show them to the others, through
 * their caret and every keystroke, so the field goes back to being the page's own.
 */
const waitForInvisible = Effect.fn('for invisible wait')(function* (options: {
  readonly presenceOf: (thread: string) => Stream.Stream<SharedPresence, unknown>
  readonly generations: Stream.Stream<unknown>
  readonly threadId: string
  readonly self: string
}) {
  while (true) {
    const outcome = yield* options.presenceOf(options.threadId).pipe(
      Stream.filter(answer => answer.watchers.some(watcher => watcher.participant === (answer.you ?? options.self) && watcher.invisible === true)),
      Stream.runHead,
      Effect.map(hidden => ({ hidden, missing: false })),
      // A lost read proves nothing either way: the field stays shared and presence is followed again later.
      Effect.catch(error => Effect.succeed({ hidden: Option.none<SharedPresence>(), missing: presenceMissing(error) })),
    )
    if (Option.isSome(outcome.hidden)) return
    yield* untilWorthFollowing({ missing: outcome.missing, generations: options.generations })
  }
})

export interface BindWhenSharedOptions {
  readonly client: PresenceGateClient
  readonly threadId: string
  readonly field: DraftField
  /** The caret container; the binder finds it next to the field when omitted. */
  readonly container?: HTMLElement | null | undefined
  readonly report: ComposerReports
  /** Test seam; defaults to `presence.changed` on the client. */
  readonly presenceOf?: (thread: string) => Stream.Stream<SharedPresence, unknown>
  readonly session?: string
  /**
   * What runs on the field while no one else is on the thread, stopped before the shared draft takes the field: the
   * composer keeps the person's own draft on the server (`kept-draft.ts`). Nothing by default.
   */
  readonly whileAlone?: Effect.Effect<never>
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
    const company = yield* Effect.raceFirst(
      waitForCompany({ presenceOf, generations: options.client.generations, threadId: options.threadId, self }),
      options.whileAlone ?? Effect.never,
    )
    const { bindSharedComposer } = yield* pageCode(() => import('./shared-composer.ts'))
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
      waitForInvisible({ presenceOf, generations: options.client.generations, threadId: options.threadId, self }),
    )
  }
})
