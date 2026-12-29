import { EventBus, type EventBusShape, EventTopic } from '@notrecode/events-bus'
import { contribute } from '@notrecode/kernel/contribution'
import { callerIsPerson, CurrentInvocation } from '@notrecode/kernel/invocation'
import { invoke, isLoaded, Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import {
  SharedPanelFailure,
  SharedPanelRefused,
  sharedPanelsSet,
  sharedPanelsWatch,
  type SharedPanelsWatchElement,
} from '@notrecode/runtime-contracts/shared-panel-feed'
import { type PanelLimits, sharedPanelsCheck, sharedPanelsKinds, sharedPanelsRefresh } from '@notrecode/runtime-contracts/shared-panels'
import { followThreadPurge, isThreadNotFound } from '@notrecode/runtime-contracts/thread-purge'
import { migrate } from '@notrecode/storage'
import { Clock, Effect, RcMap, Schema, Semaphore, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { operations, sharedPanelsGet } from './contracts.ts'
import { entries as exposures } from './exposures.ts'
import type { SharedPanelsOptions } from './options.ts'
import { makeSharedPanelStore, migrations, type SharedPanelStore } from './store.ts'

/** A call changed a panel: which one and its newest revision, never a value. */
const changedTopic = EventTopic.make({
  name: 'sharedPanels.changed',
  schema: Schema.Struct({ thread: Schema.String, kind: Schema.String, panel: Schema.String, revision: Schema.Int }),
})

/** The owner of a kind asks open views to ask it again. */
const refreshedTopic = EventTopic.make({ name: 'sharedPanels.refreshed', schema: sharedPanelsRefresh.input })

const defaultCeiling: PanelLimits = { keys: 5_000, valueBytes: 64_000, totalBytes: 8_000_000 }

/** How long the owner of a kind may take to say which panel an id stands for. */
const checkSeconds = 5

const unknownKind = (kind: string) =>
  new SharedPanelRefused({
    reason: 'unknown-kind',
    message: `No plugin that is on shares panels of the kind "${kind}".`,
    hint: 'Turn on the plugin the panel belongs to: `notre plugins list` shows them, `notre plugins enable <plugin>` turns one on. What was set stays stored.',
  })

const unknownPanel = (message: string, hint: string) => new SharedPanelRefused({ reason: 'unknown-panel', message, hint })

/** Asks the owner of the kind, which gets a limited time: a read or a write never hangs on another plugin. */
const check = (input: typeof sharedPanelsCheck.input.Type) =>
  invoke(sharedPanelsCheck, input).pipe(
    Effect.timeoutOrElse({
      duration: `${checkSeconds} seconds`,
      orElse: () =>
        Effect.fail(
          new SharedPanelFailure({
            message: `The plugin that owns panels of the kind "${input.kind}" did not answer within ${checkSeconds} seconds.`,
            hint: 'Try again. If it goes on, `notre shared-panels kinds` names the plugin; turn it off and on again.',
          }),
        ),
    }),
  )

/** Without a threads plugin nobody can say, and then the panel's owner decides alone. */
const requireThread = Effect.fn('shared-panels thread')(function* (thread: string) {
  const kernel = yield* Kernel
  if (!(yield* isLoaded(kernel, 'threads.get'))) return
  yield* kernel.invokeEncoded('threads.get', { thread }).pipe(
    Effect.catchTag('OperationFailed', failed =>
      Effect.fail(
        isThreadNotFound(failed)
          ? unknownPanel('The thread of this panel does not exist.', 'Open a thread that exists, and use the panel there.')
          : new SharedPanelFailure({
              message: `the thread of this panel could not be read: ${failed.message}`,
              hint: 'Try again; nothing was changed.',
            }),
      ),
    ),
  )
})

/** Follows one id: every entry of its panel once, then what changed, and the panel it stands for when that changes. */
const follow = (options: {
  readonly at: typeof sharedPanelsWatch.input.Type
  readonly store: SharedPanelStore
  readonly bus: EventBusShape
  /** The most keys any panel keeps here. */
  readonly ceiling: number
}) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const { thread, kind, id } = options.at
      // Subscribe before reading, so a change in between is in the first read or has a later notice.
      const changed = yield* options.bus.subscribe(changedTopic)
      const refreshed = yield* options.bus.subscribe(refreshedTopic)

      const place = Effect.map(check({ thread, kind, id, changes: [] }), found =>
        found._tag === 'Unknown' ? { panel: null, closed: null } : { panel: found.panel, closed: found.closed },
      )
      let shown: Effect.Success<typeof place> = yield* place
      let cursor = 0

      const read = Effect.fnUntraced(function* (all: boolean) {
        const entries = shown.panel === null ? [] : yield* options.store.entries({ thread, kind, panel: shown.panel, after: all ? 0 : cursor })

        cursor = entries.at(-1)?.revision ?? (all ? 0 : cursor)
        return { _tag: 'Values', ...shown, all, entries } satisfies SharedPanelsWatchElement
      })
      const readNew = Effect.gen(function* () {
        // oxlint-disable-next-line antislop/no-passthrough-variable -- a snapshot: `read` below moves `cursor`
        const before = cursor
        const element = yield* read(false)
        if (element.entries.length === 0) return []
        const declared = (yield* invoke(sharedPanelsKinds, {})).find(each => each.kind === kind)

        const remembered = Math.min(declared?.limits.keys ?? 0, options.ceiling)
        // A panel remembers as many removed keys as it may hold. Further behind than that, one may be forgotten, and only
        // a full list says that its key is gone. The gap is counted from what was read and not from the notice: the panel
        // may have changed again since the notice was sent.
        return cursor - before > remembered ? [yield* read(true)] : [element]
      })

      const askAgain = Effect.gen(function* () {
        // oxlint-disable-next-line antislop/no-passthrough-variable -- a snapshot: the next line replaces `shown`
        const before = shown
        shown = yield* place
        if (shown.panel !== before.panel) return [yield* read(true)]

        // Only the words changed: the entries the view holds are still right.
        return shown.closed === before.closed ? [] : [{ _tag: 'Values', ...shown, all: false, entries: [] } satisfies SharedPanelsWatchElement]
      })

      const first = yield* read(true)
      type Delivery = Stream.Success<typeof changed> | Stream.Success<typeof refreshed>
      const next = Effect.fnUntraced(function* (delivery: Delivery) {
        // Notices were lost, and nobody knows which or how many: ask again, and read everything.
        if (delivery._tag === 'Lagged') {
          const asked = yield* askAgain
          return asked.some(element => element.all) ? asked : [yield* read(true)]
        }
        const notice = delivery.value
        if (notice.thread !== thread || notice.kind !== kind) return []
        if (!('revision' in notice)) return yield* askAgain

        return notice.panel === shown.panel && notice.revision > cursor ? yield* readNew : []
      })

      const updates = Stream.merge(changed, refreshed).pipe(Stream.mapEffect(next), Stream.flattenIterable)
      return Stream.concat(Stream.succeed(first), updates)
    }).pipe(Effect.withSpan('shared-panels watch')),
  )

export const sharedPanelsPlugin = (options: SharedPanelsOptions = {}) =>
  definePlugin({
    id: 'shared-panels',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'shared-panels', migrations })
      const store = makeSharedPanelStore(sql)
      const bus = yield* EventBus
      const ceiling = { ...defaultCeiling, ...options.ceiling }

      // One permit per thread, so an owner that is slow in one thread holds no other. It is there for the purge alone: a
      // write looks whether its thread exists and stores under the permit, and the purge removes under it, so a write
      // never lands after its thread was purged. Between processes the database transaction is what is correct.
      const locks = yield* RcMap.make({ lookup: (_thread: string) => Semaphore.make(1) })
      const alone = <A, E, R>(thread: string, effect: Effect.Effect<A, E, R>) =>
        Effect.scoped(Effect.flatMap(RcMap.get(locks, thread), lock => lock.withPermit(effect)))

      const purge = followThreadPurge({
        plugin: 'shared-panels',
        kept: 'values of shared panels',
        operations: { purge: 'threads.purge', read: 'threads.get' },
        notes: {
          purging: store.purging,
          settled: store.settled,
          remove: threads => Effect.forEach(threads, thread => alone(thread, store.remove(thread)), { discard: true }),
          unsettled: store.unsettled,
        },
      })
      yield* purge.resume

      const get = Effect.fn('shared-panels get')(function* (input: typeof sharedPanelsGet.input.Type) {
        const kinds = new Set((yield* invoke(sharedPanelsKinds, {})).map(each => each.kind))
        const panels = yield* store.panels(input)

        return { panels: panels.map(each => ({ ...each, owner: kinds.has(each.kind) ? ('on' as const) : ('off' as const) })) }
      })

      const set = Effect.fn('shared-panels set')(function* (input: typeof sharedPanelsSet.input.Type) {
        const { thread, kind, id, changes } = input
        const declared = (yield* invoke(sharedPanelsKinds, {})).find(each => each.kind === kind)
        if (declared === undefined) return yield* unknownKind(kind)
        if (declared.writers === 'people' && !(yield* callerIsPerson)) {
          return yield* new SharedPanelRefused({
            reason: 'people-only',
            message: `Only a person changes a panel of the kind "${kind}".`,
            hint: 'Ask the user to change it in the thread; read what is set with sharedPanels.get.',
          })
        }
        // From the call itself, never from its input: nobody writes in another's name.
        const { participant } = yield* CurrentInvocation
        const writer = JSON.stringify([participant.id, participant.installation ?? null])

        const writeAlone = Effect.gen(function* () {
          yield* requireThread(thread)
          const found = yield* check({ thread, kind, id, changes: changes.map(({ held: _held, ...change }) => change) })
          if (found._tag === 'Unknown') {
            return yield* unknownPanel(`This thread has no ${kind} behind this panel.`, 'Open the thread again and use the panel it shows now.')
          }
          if (found.closed !== null) {
            return yield* new SharedPanelRefused({
              reason: 'closed',
              message: found.closed,
              hint: 'Use the panel the thread shows now; this one only shows what was set.',
            })
          }
          if (found.bad.length > 0) {
            return yield* new SharedPanelRefused({
              reason: 'bad-value',
              message: `A panel of the kind "${kind}" does not take the value of ${found.bad.map(key => `"${key}"`).join(', ')}, so nothing of this call was saved.`,
              hint: `Send a value of the form the plugin "${declared.plugin}" describes.`,
            })
          }

          const at = { thread, kind, panel: found.panel }
          const limits = {
            keys: Math.min(declared.limits.keys, ceiling.keys),
            valueBytes: Math.min(declared.limits.valueBytes, ceiling.valueBytes),
            totalBytes: Math.min(declared.limits.totalBytes, ceiling.totalBytes),
          }
          const now = yield* Clock.currentTimeMillis
          // Not interruptible: a caller that goes away right after the commit must not keep the others from hearing of it.
          return yield* Effect.uninterruptible(
            Effect.gen(function* () {
              const written = yield* store.write({ ...at, writer, ...input.write, changes, limits, at: now })
              if (written.newest !== undefined) yield* bus.publish(changedTopic, { ...at, revision: written.newest })

              return { panel: found.panel, changes: written.changes }
            }),
          )
        })
        return yield* alone(thread, writeAlone)
      })

      return [
        contribute(sharedPanelsGet).impl({ name: 'sqlite', strength: 'default', run: get }),
        contribute(sharedPanelsWatch).impl({ name: 'sqlite', strength: 'default', run: at => follow({ at, store, bus, ceiling: ceiling.keys }) }),
        contribute(sharedPanelsSet).impl({ name: 'sqlite', strength: 'default', run: set }),
        contribute(sharedPanelsKinds).impl({ name: 'none', strength: 'default', run: () => Effect.succeed([]) }),
        // An owner's answer for its own kind is stronger, so this one is left with the kinds nobody declared.
        contribute(sharedPanelsCheck).impl({ name: 'undeclared', strength: 'default', run: input => Effect.fail(unknownKind(input.kind)) }),
        contribute(sharedPanelsRefresh).impl({ name: 'bus', strength: 'default', run: input => bus.publish(refreshedTopic, input) }),
        purge.contribution,
        whenLoaded(exposeTools({ name: 'shared-panels', entries: exposures })),
      ]
    }),
  })
