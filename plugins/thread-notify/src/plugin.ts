import { AskedAddress } from '@notrecode/runtime-contracts/asked-address'
import { questionsAsk } from '@notrecode/agent-loop/questions'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { type Goal, goalsBlock, goalsComplete, goalsContinue, goalsGet } from '@notrecode/goals/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, type Invocation, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, KernelHandle, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { HostLifetime } from '@notrecode/runtime-contracts/services'
import { runsGet, runsWatch, RunStates } from '@notrecode/runs/contracts'
import { type Migration, migrate } from '@notrecode/storage'
import { messagesList, messagesSend, threadsCreate, threadsGet } from '@notrecode/threads/contracts'
import { ThreadSections } from '@notrecode/threads/thread-sections'
import { Cause, Clock, Effect, PubSub, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  allThreadEvents,
  operations,
  type SubscriptionEntry,
  ThreadWatchRefused,
  threadsMute,
  threadsSubscribe,
  threadsSubscriptions,
  threadsSubscriptionsWatch,
  threadsUnsubscribe,
} from './contracts.ts'
import { NoticeData, threadNoticeExtension, type ThreadNotice } from './notice-data.ts'
import { ReaderWake } from './reader-wake.ts'
import { makeWatchStore, type Notice, type WatchRecord, type WatchStore } from './store.ts'
import {
  muteCommand,
  subscribersCard,
  subscriptionsCard,
  subscriptionsCommand,
  subscriptionsMenuItem,
  threadNoticeItem,
  unsubscribeCommand,
} from './ui-metadata.ts'
import { defaultPreviewChars, type WatchEdge, WatchModel } from './watch-model.ts'

export interface ThreadNotifyOptions {
  /** How much of the turn's last answer a notice quotes, in characters. Default 320. */
  readonly previewChars?: number
  /** Tell subscribers when the thread asks a question and waits for the answer. Default true. */
  readonly questions?: boolean
  /** Tell subscribers when the thread's goal completes, blocks or pauses. Default true. */
  readonly goals?: boolean
}

export const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-thread-notify',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.andThen(
        sql`CREATE TABLE thread_turn_watches (
          subscriber_thread TEXT NOT NULL,
          target_thread TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          created_by TEXT NOT NULL,
          source TEXT NOT NULL,
          PRIMARY KEY (subscriber_thread, target_thread)
        )`,
        Effect.andThen(
          sql`CREATE INDEX thread_turn_watches_target ON thread_turn_watches (target_thread, created_at)`,
          Effect.andThen(
            sql`CREATE TABLE thread_turn_notices (
              run_id TEXT NOT NULL,
              subscriber_thread TEXT NOT NULL,
              target_thread TEXT NOT NULL,
              claimed_at INTEGER NOT NULL,
              message_id TEXT,
              PRIMARY KEY (run_id, subscriber_thread)
            )`,
            Effect.andThen(
              sql`CREATE INDEX thread_turn_notices_target ON thread_turn_notices (target_thread, claimed_at)`,
              sql`CREATE TABLE thread_notify_state (id INTEGER PRIMARY KEY CHECK (id = 1), cursor INTEGER NOT NULL)`,
            ),
          ),
        ),
      ),
    ),
  },
  {
    /** A muted watch keeps recording turns and stops waking its subscriber: one column, defaulting to waking. */
    id: '002-thread-notify-mute',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => sql`ALTER TABLE thread_turn_watches ADD COLUMN muted INTEGER NOT NULL DEFAULT 0`),
  },
  {
    /** Which events a watch reports (`threads.subscribe`): every one for the watches recorded before the choice existed. */
    id: '003-thread-notify-events',
    run: Effect.flatMap(
      Effect.service(SqlClient.SqlClient),
      sql => sql`ALTER TABLE thread_turn_watches ADD COLUMN events TEXT NOT NULL DEFAULT 'turn,question,goal'`,
    ),
  },
  {
    /** A notice stays open until it is posted and its reader woken. One recorded before has no `notice`, so it is never open. */
    id: '004-thread-notify-unfinished',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`ALTER TABLE thread_turn_notices ADD COLUMN notice TEXT`
      yield* sql`ALTER TABLE thread_turn_notices ADD COLUMN done_at INTEGER`
    }),
  },
  {
    /** Whoever recorded the watch, as JSON: the turn it wakes acts for them. A watch recorded before names nobody until it is asked for again. */
    id: '005-thread-notify-acts-for',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => sql`ALTER TABLE thread_turn_watches ADD COLUMN acts_for TEXT`),
  },
  {
    // migration-guard-allow: thread_turn_notices holds one row per recorded notice, pruned by retention, and the waiting index covers only the few rows still waiting
    /** A waiting notice: posted, left for the reader's next turn, woken for only when nothing else will wake the reader. */
    id: '006-thread-notify-waiting',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`ALTER TABLE thread_turn_notices ADD COLUMN waiting INTEGER NOT NULL DEFAULT 0`
      yield* sql`ALTER TABLE thread_turn_notices ADD COLUMN message_seq INTEGER`
      yield* sql`CREATE INDEX thread_turn_notices_waiting ON thread_turn_notices (subscriber_thread, waiting)`
    }),
  },
]

/** A turn's messages are read newest first, bounded: the answer this turn posted is in the last few. */
const answerScanLimit = 30

/** Notices older than this are pruned at boot: the table is an idempotency key, not a history. */
const noticeRetentionMillis = 30 * 24 * 3_600_000

/** What a failure says in a log line, without leaking the whole cause into one sentence. */
const failureMessage = (error: { readonly _tag: string; readonly message?: string }) =>
  `${error._tag}${error.message === undefined ? '' : `: ${error.message}`}`

/**
 * The plugin's UI (`plans/work/plugin-ui.md` §7): two context cards drawn by the shared column reader, plus the commands
 * around them. A thread's subscriptions are about that thread, so they sit beside it rather than in a panel that had to be
 * opened on one (owner, 2026-12-18).
 */
const subscriptionsUi = contributeUi({
  plugin: 'thread-notify',
  entries: [subscriptionsCard, subscribersCard, subscriptionsCommand, muteCommand, unsubscribeCommand, subscriptionsMenuItem, threadNoticeItem],
})

/**
 * Turns of threads an agent created or asked to watch report back to the creator: each `agent.turn` run end sends one
 * notice (status and a bounded answer) to every subscribed thread and wakes it. Delegation children are excluded by
 * their creator passing `notifyCreator: false`, because `delegation.report` already wakes the coordinator with results.
 *
 * Delivery is the typed context-injection path, not `notify.publish`: the subscriber is an agent turn, so the notice is
 * a thread message (a `Text` part plus the typed `Extension` part `thread-notify.notice`) that the agent loop reads as
 * input, followed by `agent.run` on that thread. `notify.publish` reaches a person's inbox and would never wake it.
 */
export const threadNotifyPlugin = (options: ThreadNotifyOptions = {}) =>
  definePlugin({
    id: 'thread-notify',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const previewChars = Math.max(80, Math.min(2_000, options.previewChars ?? defaultPreviewChars))
      yield* migrate({ plugin: 'thread-notify', migrations })
      const sql = yield* SqlClient.SqlClient
      const recorded = makeWatchStore(sql)
      const changes = yield* PubSub.sliding<WatchEdge>(256)
      /** A write of one pair that tells whoever follows either thread, when it changed something. */
      const telling =
        <I extends WatchEdge, A, E>(write: (input: I) => Effect.Effect<A, E>, changed: (answer: A) => boolean) =>
        (input: I) =>
          Effect.tap(write(input), answer => (changed(answer) ? PubSub.publish(changes, { subscriber: input.subscriber, target: input.target }) : Effect.void))
      const store: WatchStore = {
        ...recorded,
        subscribe: telling(recorded.subscribe, added => added),
        setEvents: telling(recorded.setEvents, found => found),
        mute: telling(recorded.mute, answer => answer.changed),
        unsubscribe: telling(recorded.unsubscribe, removed => removed),
      }
      const readerWake = ReaderWake.make({ store, scope: yield* Effect.scope })
      const handle = yield* KernelHandle
      // A short command beside a server leaves the interrupted notices to it.
      const recovers = (yield* HostLifetime).recoverRuns !== false

      yield* store
        .pruneNotices((yield* Clock.currentTimeMillis) - noticeRetentionMillis)
        .pipe(
          Effect.catchTag('ThreadNotifyStorageFailed', error =>
            Effect.logWarning(`the stale turn-end notices were not pruned: ${failureMessage(error)}; ${error.hint}`),
          ),
        )

      /** The thread a caller hears from: only an agent's own thread scope, never a person or an trigger. */
      const creatorThreadOf = (invocation: Invocation) => (invocation.participant.kind === 'agent' ? invocation.scope.thread : undefined)

      /** Record the edge unless the pair would wake the two threads forever; a refusal is logged with its recovery hint. */
      const recordEdge = (input: { readonly subscriber: string; readonly target: string; readonly by: Participant; readonly source: 'create' | 'prompt' }) =>
        Effect.gen(function* () {
          const refusal = WatchModel.refusalOf({ ...input, edges: yield* store.edges })
          if (refusal !== undefined) {
            yield* Effect.logWarning(`no turn-end notice was recorded: ${refusal.message}`, {
              subscriber: input.subscriber,
              target: input.target,
              hint: refusal.hint,
            })
            return
          }
          yield* store.subscribe({ ...input, at: yield* Clock.currentTimeMillis })
        }).pipe(
          Effect.catchTag('ThreadNotifyStorageFailed', error =>
            Effect.logWarning(`the turn-end subscription was not recorded: ${failureMessage(error)}; ${error.hint}`),
          ),
        )

      const creatorEdge = whenLoaded(
        contribute(threadsCreate).observe({
          name: 'creator-turn-notices',
          tap: event => {
            if (event._tag !== 'Succeeded' || event.input.notifyCreator === false || event.output.temporary === true) return Effect.void
            return Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              const subscriber = creatorThreadOf(invocation)
              if (subscriber === undefined || subscriber === event.output.id) return
              yield* recordEdge({ subscriber, target: event.output.id, by: invocation.participant, source: 'create' })
            })
          },
        }),
      )

      /**
       * A prompt the caller asked to watch: the edge exists before the turn can end, so the first turn end is not missed.
       * `messages.send` is how an agent prompts another thread; `agent.delegate` reports its children itself.
       */
      const promptEdge = whenLoaded(
        contribute(messagesSend).observe({
          name: 'watched-prompt-turn-notices',
          tap: event => {
            if (event._tag !== 'Succeeded' || event.input.watch !== true) return Effect.void
            return Effect.gen(function* () {
              const kernel = yield* Kernel
              const invocation = yield* CurrentInvocation
              const subscriber = creatorThreadOf(invocation)
              if (subscriber === undefined || subscriber === event.output.thread) return
              const read = yield* Effect.result(kernel.invoke(threadsGet, { thread: event.output.thread }))
              if (read._tag === 'Success') {
                if (read.success.temporary === true) return
              } else if (read.failure._tag === 'ThreadNotFound') {
                return
              } else {
                yield* Effect.logWarning('thread-notify: could not read the watched thread; the watch is recorded', {
                  thread: event.output.thread,
                })
              }
              yield* recordEdge({ subscriber, target: event.output.thread, by: invocation.participant, source: 'prompt' })
            }).pipe(Effect.catchCause(cause => Effect.logWarning('thread-notify: the watched prompt watch could not be recorded', cause)))
          },
        }),
      )

      /**
       * The thread whose subscriptions a caller may read and mute: its own run scope, or — for a person, whose call has
       * no thread — the thread it names. A thread naming another one is refused, never silently answered for its own.
       */
      const readableThread = (invocation: Invocation, requested: string | undefined) =>
        Effect.gen(function* () {
          const scope = invocation.scope.thread
          if (scope !== undefined && requested !== undefined && requested !== scope)
            return yield* new ThreadWatchRefused({
              message: `thread ${scope} may not read or mute the subscriptions of thread ${requested}`,
              hint: 'A thread reads and mutes only its own subscriptions; a person changes another thread’s with `notre threads subscriptions --thread <id>`.',
            })
          const thread = scope ?? requested
          if (thread === undefined)
            return yield* new ThreadWatchRefused({
              message: 'no thread to read subscriptions for',
              hint: 'Call it inside a thread, or pass thread (the subscriber thread’s id).',
            })

          return thread
        })

      /** A thread as the caller reads it: null once it is gone, `hidden` when the caller may not read it. */
      const seen = (kernel: KernelShape, thread: string) =>
        kernel.invoke(threadsGet, { thread }).pipe(
          Effect.catchTag('OperationDenied', () => Effect.succeed('hidden' as const)),
          Effect.orElseSucceed(() => null),
        )

      /** Each end's title, read once per entry: a thread that is gone still lists, with its id and no title. One the caller may not read is left out. */
      const titled = (kernel: KernelShape, records: ReadonlyArray<WatchRecord>, side: 'watching' | 'watchers') =>
        Effect.gen(function* () {
          const entries: Array<SubscriptionEntry> = []
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one title lookup per listed subscription
          for (const record of records) {
            const thread = yield* seen(kernel, record.thread)
            if (thread === 'hidden') continue
            entries.push({
              thread: record.thread,
              title: thread?.title ?? null,
              muted: record.muted,
              state: record.muted ? 'muted' : null,
              source: record.source,
              origin: WatchModel.originOf({ source: record.source, side }),
              since: record.since,
              events: [...record.events],
            })
          }

          return entries
        })

      const subscriptions = contribute(threadsSubscriptions).impl({
        name: 'thread-notify',
        run: input =>
          Effect.gen(function* () {
            const invocation = yield* CurrentInvocation
            const thread = yield* readableThread(invocation, input.thread)
            const kernel = yield* handle.ready

            return {
              thread,
              watching: yield* titled(kernel, yield* store.watchingOf(thread), 'watching'),
              watchers: yield* titled(kernel, yield* store.watchersOf(thread), 'watchers'),
            }
          }),
      })

      const watch = contribute(threadsSubscriptionsWatch).impl({
        name: 'pubsub',
        run: input =>
          Stream.unwrap(
            Effect.gen(function* () {
              const thread = yield* readableThread(yield* CurrentInvocation, input.thread)
              const kernel = yield* handle.ready
              const subscription = yield* PubSub.subscribe(changes)
              // A pair the list leaves out is not told either: the event alone would say a hidden thread is there.
              const ofThread = Stream.fromSubscription(subscription).pipe(
                Stream.filter(edge => edge.subscriber === thread || edge.target === thread),
                Stream.filterEffect(edge => Effect.map(seen(kernel, edge.subscriber === thread ? edge.target : edge.subscriber), other => other !== 'hidden')),
              )

              // The first event answers the subscription itself, so a change before it is not lost to a view that read already.
              return Stream.mapEffect(Stream.concat(Stream.make(null), ofThread), () => Effect.map(Clock.currentTimeMillis, at => ({ at })))
            }),
          ),
      })

      const mute = contribute(threadsMute).impl({
        name: 'thread-notify',
        run: input =>
          Effect.gen(function* () {
            const invocation = yield* CurrentInvocation
            const subscriber = yield* readableThread(invocation, input.thread)
            return yield* store.mute({ subscriber, target: input.target, muted: input.muted })
          }),
      })

      /**
       * A subscription a person or an agent asks for by name: the same loop guard as the ones `threads.create` and a
       * watched prompt record, so two threads never wake each other forever. A pair already recorded gets the new events
       * and keeps its mute.
       */
      const subscribe = contribute(threadsSubscribe).impl({
        name: 'thread-notify',
        run: input =>
          Effect.gen(function* () {
            const invocation = yield* CurrentInvocation
            const subscriber = yield* readableThread(invocation, input.subscriberThreadId)
            const events = [...new Set(input.events ?? allThreadEvents)]
            const refusal = WatchModel.refusalOf({ subscriber, target: input.threadId, edges: yield* store.edges })
            const recorded = (yield* store.edges).some(edge => edge.subscriber === subscriber && edge.target === input.threadId)
            if (refusal !== undefined && !recorded) return yield* new ThreadWatchRefused({ message: refusal.message, hint: refusal.hint })
            if (recorded) {
              yield* store.setEvents({ subscriber, target: input.threadId, by: invocation.participant, events })
              return { subscribed: false, events }
            }
            const subscribed = yield* store.subscribe({
              subscriber,
              target: input.threadId,
              by: invocation.participant,
              source: 'manual',
              at: yield* Clock.currentTimeMillis,
              events,
            })

            return { subscribed, events }
          }),
      })

      const unsubscribe = contribute(threadsUnsubscribe).impl({
        name: 'thread-notify',
        run: input =>
          Effect.gen(function* () {
            const invocation = yield* CurrentInvocation
            const subscriber = invocation.scope.thread ?? input.subscriberThreadId
            if (subscriber === undefined)
              return yield* new ThreadWatchRefused({
                message: 'threads.unsubscribe has no subscriber thread',
                hint: 'Call it inside a thread, or pass subscriberThreadId (the thread that was hearing the notices).',
              })

            return { removed: yield* store.unsubscribe({ subscriber, target: input.threadId }) }
          }),
      })

      const exposures = exposeTools({
        name: 'thread-notify',
        entries: [
          {
            _tag: 'Tool',
            operation: threadsSubscriptions.id,
            render: {
              _tag: 'Text',
              lines: [
                'watching from {thread}:',
                { each: 'watching', empty: '  nothing', lines: ['  {thread} {muted|yes:muted}{muted|no:wakes you} · {source} · since {since|time}'] },
                'watchers of {thread}:',
                { each: 'watchers', empty: '  nobody', lines: ['  {thread} {muted|yes:muted}{muted|no:wakes it} · {source} · since {since|time}'] },
              ],
            },
          },
          {
            _tag: 'Tool',
            operation: threadsMute.id,
            render: {
              _tag: 'Text',
              lines: [
                '{muted|yes:muted}{muted|no:waking} the subscription to {target}',
                { when: '{changed|no:yes}', lines: ['that thread is not watching it, so nothing changed'] },
              ],
            },
          },
          {
            _tag: 'Tool',
            operation: threadsSubscribe.id,
            render: {
              _tag: 'Text',
              lines: ['{subscribed|yes:now hears}{subscribed|no:still hears} that thread: {events|join}'],
            },
          },
          {
            _tag: 'Tool',
            operation: threadsUnsubscribe.id,
            render: { _tag: 'Text', lines: ['{removed|yes:stopped the turn-end notices for that thread}{removed|no:that thread was not watching it}'] },
          },
          {
            _tag: 'Internal',
            operation: threadsSubscriptionsWatch.id,
            reason: 'subscription: the Subscriptions and Subscribers cards follow it; threads.subscriptions is the exposed read',
          },
        ],
      })

      /** The title, status, reason and bounded answer one turn end reports; read once per target, not per subscriber. */
      const noticeOf = (kernel: KernelShape, runId: string) =>
        Effect.gen(function* () {
          const run = yield* kernel.invoke(runsGet, { runId }).pipe(Effect.catchTag('RunNotFound', () => Effect.succeed(null)))
          if (run === null || !ThreadSections.isTurnKind(run.kind) || run.threadId === null || !RunStates.isTerminal(run.state)) return null
          const target = run.threadId
          const wakes = yield* store.wakesOf(target)
          if (wakes.length === 0) return null
          const targetThread = yield* kernel.invoke(threadsGet, { thread: target }).pipe(Effect.catchTag('ThreadNotFound', () => Effect.succeed(null)))
          if (targetThread === null || targetThread.archivedAt !== null) return null
          const answer = WatchModel.answerOf((yield* kernel.invoke(messagesList, { thread: target, order: 'desc', limit: answerScanLimit })).messages, runId)

          return { run, target, wakes, title: targetThread.title, answer }
        })

      /**
       * Post one recorded notice, then wake its thread so the creator reads it — unless the subscription is muted, which
       * records the turn and wakes nobody. Every step is safe to repeat, since a process can stop between any two: the
       * message is stored once per notice, and `agent.run` joins a running turn or finds nothing left to read.
       */
      const finish = (kernel: KernelShape, notice: Notice) =>
        Effect.gen(function* () {
          const done = (messageId: string | null, waiting = false, messageSeq: number | null = null) =>
            Effect.flatMap(Clock.currentTimeMillis, at => store.noticeDone({ notice, messageId, messageSeq, at, waiting }))
          const subscriberThread = yield* kernel
            .invoke(threadsGet, { thread: notice.subscriber })
            .pipe(Effect.catchTag('ThreadNotFound', () => Effect.succeed(null)))
          if (subscriberThread === null || subscriberThread.archivedAt !== null) return yield* done(null)
          const message = yield* kernel
            .invoke(messagesSend, {
              thread: notice.subscriber,
              parts: [
                { _tag: 'Text', text: notice.text },
                { _tag: 'Extension', kind: notice.kind, data: { ...notice.data } },
              ],
              once: `thread-notify:${notice.key}`,
            })
            .pipe(
              AskedAddress.ownRow(messagesSend.id, notice.subscriber),
              withInvocation(ReaderWake.invocation(notice.subscriber, notice.key)),
              Effect.catchTag('ThreadArchived', () => Effect.succeed(null)),
              Effect.catchTag('ThreadNotFound', () => Effect.succeed(null)),
            )
          if (message === null) return yield* done(null)
          if (notice.waiting === true) {
            yield* done(message.id, true, message.seq)
            yield* readerWake.afterNotice(kernel, notice.subscriber)

            return
          }
          if (!notice.wake) {
            yield* Effect.logDebug(`the muted subscription recorded the turn end of ${notice.target} without waking ${notice.subscriber}`)
            return yield* done(message.id, false, message.seq)
          }
          yield* ReaderWake.wake(kernel, notice)
          yield* done(message.id, false, message.seq)
        })

      /** The one notice a subscriber gets for one event (`key`: a run id, a question call, a goal revision). */
      const deliver = (kernel: KernelShape, notice: Notice) =>
        Effect.gen(function* () {
          const open = yield* store.openNotice({ notice, at: yield* Clock.currentTimeMillis })
          if (open !== null) yield* finish(kernel, open)
        })

      /** What an earlier process recorded and did not finish: a question or a goal's stop is told by no replayed run. */
      const finishLeft = (kernel: KernelShape) =>
        Effect.gen(function* () {
          const left = yield* store.unfinishedNotices
          yield* Effect.forEach(
            left,
            notice =>
              finish(kernel, notice).pipe(
                Effect.catchCause(cause => Effect.logWarning(`the unfinished notice for thread ${notice.subscriber} failed: ${Cause.pretty(cause)}`)),
              ),
            { discard: true },
          )
        }).pipe(Effect.catchCause(cause => Effect.logWarning(`the unfinished notices were not read: ${Cause.pretty(cause)}`)))

      const reportRun = (kernel: KernelShape, runId: string) =>
        Effect.gen(function* () {
          const notice = yield* noticeOf(kernel, runId)
          if (notice === null) return
          const target = yield* kernel.invoke(threadsGet, { thread: notice.target }).pipe(Effect.catchTag('ThreadNotFound', () => Effect.succeed(null)))
          if (target === null || target.temporary === true) return
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one notice per subscriber, in recorded order
          for (const { subscriber, muted, actsFor } of notice.wakes.filter(wake => wake.events.includes('turn'))) {
            // A completed turn waits for the reader's next turn; a muted one wakes nobody.
            const waiting = !muted && notice.run.state === 'completed'
            const reason = notice.run.reason === null || notice.run.reason.trim().length === 0 ? null : WatchModel.clip(notice.run.reason, 200)
            const data: ThreadNotice = {
              _tag: 'Turn',
              target: notice.target,
              subscriber,
              title: notice.title,
              runId,
              status: notice.run.state,
              reason,
              answer: notice.answer === undefined ? null : NoticeData.bodyOf(notice.answer, previewChars),
              ...(muted || waiting ? { wake: false } : {}),
            }
            yield* deliver(kernel, {
              key: runId,
              target: notice.target,
              subscriber,
              wake: !muted && !waiting,
              ...(waiting ? { waiting: true } : {}),
              ...(actsFor === undefined ? {} : { actsFor }),
              text: WatchModel.textOf({
                title: notice.title,
                target: notice.target,
                status: notice.run.state,
                reason: notice.run.reason,
                answer: notice.answer,
                previewChars,
              }),
              kind: threadNoticeExtension,
              data,
            }).pipe(Effect.catchCause(cause => Effect.logWarning(`the turn-end notice for thread ${subscriber} failed: ${Cause.pretty(cause)}`)))
          }
        })

      /** One event of a target thread that is not a turn end (a question, a goal stop), told to each live subscriber once. */
      const reportEvent = (input: {
        /** The subscriptions that chose this event hear it; the others stay quiet. */
        readonly event: 'question' | 'goal'
        readonly key: string
        readonly target: string
        readonly text: (title: string) => string
        readonly data: (about: { readonly target: string; readonly subscriber: string; readonly title: string }) => ThreadNotice
        /** A completed goal waits for the reader's next turn; questions, blocked and paused goals wake at once. */
        readonly waits?: boolean
      }) =>
        Effect.gen(function* () {
          const kernel = yield* handle.ready
          const wakes = (yield* store.wakesOf(input.target)).filter(wake => wake.events.includes(input.event))
          if (wakes.length === 0) return
          const targetThread = yield* kernel.invoke(threadsGet, { thread: input.target }).pipe(Effect.catchTag('ThreadNotFound', () => Effect.succeed(null)))
          if (targetThread === null || targetThread.archivedAt !== null || targetThread.temporary === true) return
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one notice per subscriber, in recorded order
          for (const { subscriber, muted, actsFor } of wakes) {
            const about = { target: input.target, subscriber, title: targetThread.title }
            const waiting = !muted && input.waits === true
            yield* deliver(kernel, {
              key: input.key,
              target: input.target,
              subscriber,
              wake: !muted && !waiting,
              ...(waiting ? { waiting: true } : {}),
              ...(actsFor === undefined ? {} : { actsFor }),
              text: input.text(about.title),
              kind: threadNoticeExtension,
              data: { ...input.data(about), ...(muted || waiting ? { wake: false } : {}) },
            })
          }
        }).pipe(Effect.catchCause(cause => Effect.logWarning(`the ${input.event} notice for thread ${input.target} failed: ${Cause.pretty(cause)}`)))

      /**
       * A question parks the asking turn until a person answers: tell the subscribers when it is asked, not when the turn
       * finally ends. Keyed by the asking call, so a resumed turn that re-asks the same question sends nothing new.
       */
      const questionNotices = whenLoaded(
        contribute(questionsAsk).observe({
          name: 'question-notices',
          tap: event => {
            if (event._tag !== 'Started') return Effect.void
            return Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              const target = event.input.threadId ?? invocation.scope.thread
              if (target === undefined) return
              const asked = event.input.questions
              const first = asked[0]
              if (first === undefined) return
              const question = asked.map(each => each.question).join('; ')
              yield* reportEvent({
                event: 'question',
                key: `question:${invocation.correlationId}:${target}:${question}`.slice(0, 400),
                target,
                text: title =>
                  WatchModel.questionTextOf({
                    title,
                    target,
                    question,
                    choices: asked.flatMap(each => (each.options ?? []).map(option => option.label)),
                  }),
                data: about => ({
                  _tag: 'Question',
                  target: about.target,
                  subscriber: about.subscriber,
                  title: about.title,
                  questions: WatchModel.questionsOf(asked),
                }),
              })
            })
          },
        }),
      )

      /** A goal that stopped working (complete, blocked, paused), told once per goal revision. */
      const goalStopped = (goal: Goal) => {
        const detail = goal.phase === 'complete' ? goal.evidence : (goal.reason?.message ?? null)
        return goal.phase === 'active'
          ? Effect.void
          : reportEvent({
              event: 'goal',
              key: `goal:${goal.id}:${goal.revision}`,
              target: goal.threadId,
              text: title =>
                WatchModel.goalTextOf({
                  title,
                  target: goal.threadId,
                  objective: goal.objective,
                  phase: goal.phase,
                  detail,
                }),
              data: about => ({
                _tag: 'Goal',
                target: about.target,
                subscriber: about.subscriber,
                title: about.title,
                goalId: goal.id,
                phase: goal.phase,
                objective: WatchModel.clip(goal.objective, 200),
                detail: detail === null || detail.trim().length === 0 ? null : NoticeData.bodyOf(detail, 400),
              }),
              waits: goal.phase === 'complete',
            })
      }

      const goalNotices = [
        whenLoaded(
          contribute(goalsComplete).observe({
            name: 'goal-notices',
            tap: event => (event._tag === 'Succeeded' ? goalStopped(event.output) : Effect.void),
          }),
        ),
        whenLoaded(
          contribute(goalsBlock).observe({
            name: 'goal-notices',
            tap: event => (event._tag === 'Succeeded' && event.output.blocked ? goalStopped(event.output.goal) : Effect.void),
          }),
        ),
        whenLoaded(
          contribute(goalsContinue).observe({
            name: 'goal-notices',
            tap: event => {
              if (event._tag !== 'Succeeded' || (event.output.action !== 'blocked' && event.output.action !== 'paused')) return Effect.void
              const goalId = event.output.goalId
              return Effect.gen(function* () {
                const kernel = yield* handle.ready
                const found = yield* kernel.invoke(goalsGet, { id: goalId })
                if (found.goal !== null) yield* goalStopped(found.goal)
              }).pipe(Effect.catchCause(cause => Effect.logWarning(`the goal notice for goal ${goalId} failed: ${Cause.pretty(cause)}`)))
            },
          }),
        ),
      ]

      /**
       * The run-settle observer: one `runs.watch` subscription for the process, resumed from the stored cursor so a
       * restart catches up on turns that ended meanwhile; the notice table makes a replay (or a second process) send one.
       */
      const followSettles = Effect.gen(function* () {
        const kernel = yield* handle.ready
        if (recovers) {
          yield* finishLeft(kernel)
          yield* readerWake.resume(kernel)
        }
        const cursor = yield* store.cursor
        yield* kernel.stream(runsWatch, cursor === undefined ? { fromNow: true } : { after: cursor }).pipe(
          Stream.filter(event => event.event._tag === 'Lifecycle'),
          Stream.runForEach(event =>
            reportRun(kernel, event.runId).pipe(
              Effect.andThen(
                event.event._tag === 'Lifecycle' && RunStates.isTerminal(event.event.state) ? readerWake.afterSettle(kernel, event.runId) : Effect.void,
              ),
              Effect.andThen(store.saveCursor(event.cursor)),
              Effect.catchCause(cause => Effect.logWarning(`a turn-end notice pass failed: ${Cause.pretty(cause)}`)),
            ),
          ),
        )
      })
      yield* Effect.forkScoped(followSettles)

      return [
        creatorEdge,
        promptEdge,
        subscriptions,
        watch,
        mute,
        subscribe,
        unsubscribe,
        subscriptionsUi,
        whenLoaded(exposures),
        ...(options.questions === false ? [] : [questionNotices]),
        ...(options.goals === false ? [] : goalNotices),
      ]
    }),
  })
