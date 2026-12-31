import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/** A subscription that would wake the two threads forever, or a thread watching itself: the pair is not recorded. */
export class ThreadWatchRefused extends Schema.TaggedError<ThreadWatchRefused>()('ThreadWatchRefused', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The subscriptions table could not be read or written; nothing about the notice is claimed. */
export class ThreadNotifyStorageFailed extends Schema.TaggedError<ThreadNotifyStorageFailed>()('ThreadNotifyStorageFailed', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** What a subscription reports: a turn's end, a question the thread asks, its goal stopping. */
export const ThreadEvent = Schema.Literals(['turn', 'question', 'goal'])
export type ThreadEvent = typeof ThreadEvent.Type

/** Every event: what a subscription recorded by `threads.create` or `messages.send { watch: true }` hears. */
export const allThreadEvents: ReadonlyArray<ThreadEvent> = ['turn', 'question', 'goal']

export const threadsSubscribe = defineOperation({
  id: 'threads.subscribe',
  kind: 'mutation',
  asksAs: { does: 'posts what a thread does in a thread of another installation', elsewhere: 'subscriberThreadId', standing: true },
  description:
    'Make one thread hear another: each chosen event of `threadId` (a turn ending, a question it asks, its goal stopping) posts a notice into the subscriber. A question, a failure or a stopped goal wakes you at once. A finished turn waits for your next turn; you are woken for it only when nothing else will wake you. Defaults the subscriber to the calling thread; a person passes `subscriberThreadId`. A pair that would make two threads wake each other forever, or a thread hearing itself, is refused. Subscribing again replaces the events and keeps the mute. Runs only when the person asked.',
  input: Schema.Struct({
    threadId: Schema.NonEmptyString.annotate({ description: 'The thread to hear.' }),
    subscriberThreadId: Schema.optionalKey(Schema.NonEmptyString).annotate({
      description: 'The thread that hears it; defaults to the calling thread’s scope.',
    }),
    events: Schema.optionalKey(Schema.NonEmptyArray(ThreadEvent).annotate({ description: 'Which events it hears: turn, question, goal. Default all three.' })),
  }),
  output: Schema.Struct({ subscribed: Schema.Boolean, events: Schema.Array(ThreadEvent) }),
  error: Schema.Union([ThreadWatchRefused, ThreadNotifyStorageFailed]),
})

export const threadsUnsubscribe = defineOperation({
  id: 'threads.unsubscribe',
  kind: 'mutation',
  description:
    'Unsubscribe from the turn-end notices a thread receives from another thread: `threadId` is the thread it was hearing. Defaults the subscriber to the calling thread, so an agent cannot remove another thread’s subscription; a person passes `subscriberThreadId` for a thread with no call scope. Idempotent. Runs only when the person asked.',
  input: Schema.Struct({
    threadId: Schema.NonEmptyString.annotate({ description: 'The thread whose turn ends were being reported.' }),
    subscriberThreadId: Schema.optionalKey(Schema.NonEmptyString).annotate({
      description: 'The thread that heard the notices; defaults to the calling thread’s scope.',
    }),
  }),
  output: Schema.Struct({ removed: Schema.Boolean }),
  error: Schema.Union([ThreadWatchRefused, ThreadNotifyStorageFailed]),
})

/** One recorded subscription, as `threads.subscriptions` reports it: the thread at the other end, and whether it wakes. */
export const SubscriptionEntry = Schema.Struct({
  /** The other end: the watched thread under `watching`, the subscribed thread under `watchers`. */
  thread: Schema.String,
  /** That thread's title, or null when it is gone. */
  title: Schema.NullOr(Schema.String),
  /** A muted subscription still records each turn's notice in the subscriber, and starts no turn to read it. */
  muted: Schema.Boolean,
  /** The same in a word a row draws: `muted`, or null while it wakes. */
  state: Schema.NullOr(Schema.Literal('muted')),
  /** `create` when `threads.create` recorded it, `prompt` when `messages.send { watch: true }` did, `manual` for `threads.subscribe`. */
  source: Schema.String,
  /** Why the subscriber hears the target, in words, from the side the entry is listed on (`created here`). */
  origin: Schema.String,
  /** The events it reports. */
  events: Schema.Array(ThreadEvent),
  /** When it was recorded, in epoch milliseconds. */
  since: Schema.Int,
})
export type SubscriptionEntry = typeof SubscriptionEntry.Type

export const threadsSubscriptions = defineOperation({
  id: 'threads.subscriptions',
  kind: 'query',
  description:
    'The turn-end notices of one thread, both directions: `watching` is what it hears, `watchers` is who hears it, each with whether it wakes and since when. Defaults to the calling thread, and a thread reads only its own; a person with no thread scope passes `thread`.',
  input: Schema.Struct({
    thread: Schema.optionalKey(Schema.NonEmptyString).annotate({ description: 'The thread to read; defaults to the calling thread’s scope.' }),
  }),
  output: Schema.Struct({
    thread: Schema.String,
    watching: Schema.Array(SubscriptionEntry),
    watchers: Schema.Array(SubscriptionEntry),
  }),
  error: Schema.Union([ThreadWatchRefused, ThreadNotifyStorageFailed]),
})

export const threadsSubscriptionsWatch = defineOperation({
  id: 'threads.subscriptionsWatch',
  kind: 'subscription',
  onGenerationChange: 'restart',
  description:
    'Once on subscribing, then each time a subscription of one thread is recorded, muted, resumed, given other events or stopped, on either side, with when it was seen: what a live view follows to read `threads.subscriptions` again. A pair whose other thread the caller may not read is not told. Read-only.',
  // Named, never defaulted: the right on a named thread is checked again while the stream is open.
  input: Schema.Struct({ thread: Schema.NonEmptyString.annotate({ description: 'The thread to follow; a thread follows only its own.' }) }),
  output: Schema.Struct({ at: Schema.Number }),
  error: ThreadWatchRefused,
})

export const threadsMute = defineOperation({
  id: 'threads.mute',
  kind: 'mutation',
  description:
    'Mute one turn-end subscription so it stops waking its subscriber, or let it wake again: the watch is kept, so a muted one still posts each turn’s notice into that thread and starts no turn to read it. `thread` is the subscriber and defaults to the calling thread; `muted: false` restores the wake. Idempotent, and a pair nobody recorded changes nothing. Runs only when the person asked.',
  input: Schema.Struct({
    thread: Schema.optionalKey(Schema.NonEmptyString).annotate({
      description: 'The subscribed thread, whose wake this changes; defaults to the calling thread’s scope.',
    }),
    target: Schema.NonEmptyString.annotate({ description: 'The thread whose turn ends the subscription reports.' }),
    muted: Schema.Boolean.annotate({ description: 'True stops the wake, false starts it again.' }),
  }),
  output: Schema.Struct({ changed: Schema.Boolean, muted: Schema.Boolean }),
  error: Schema.Union([ThreadWatchRefused, ThreadNotifyStorageFailed]),
})

export const operations = [threadsSubscriptions, threadsSubscriptionsWatch, threadsMute, threadsSubscribe, threadsUnsubscribe] as const
