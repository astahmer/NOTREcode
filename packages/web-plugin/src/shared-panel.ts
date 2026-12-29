import { sharedPanelsSet, sharedPanelsWatch } from '@notrecode/runtime-contracts/shared-panel-feed'
import { Disconnected, type TransportClient } from '@notrecode/transport/client'
import { Effect, Equal, Option, Schema, type Scope, Stream, SubscriptionRef } from 'effect'
import { Connection, Intent, KernelClient } from './client.ts'
import {
  answered,
  type Call,
  changed,
  connection,
  emptyPanel,
  isIdle,
  isLive,
  isReady,
  noticeOf,
  type PanelError,
  type PanelNotice,
  type PanelState,
  received,
  refused,
  rights,
  shownValues,
  take,
  unfollowed,
  waitedLong,
  wireChanges,
} from './shared-panel-state.ts'

interface PanelPlace {
  readonly thread: string
  readonly kind: string
  readonly id: string
}

export interface SharedPanel {
  /** What to draw: the latest at once, then each change. `loaded` is false until the first values came or are known to be missing. */
  readonly values: Stream.Stream<{ readonly loaded: boolean; readonly values: Readonly<Record<string, Schema.Json>> }>
  /** Shows the value at once and saves it. Returns when it is shown, not when it is saved. `pressed: false`: no person pressed for it. */
  readonly set: (key: string, value: Schema.Json, options?: { readonly pressed?: boolean }) => Effect.Effect<void>
  readonly remove: (key: string, options?: { readonly pressed?: boolean }) => Effect.Effect<void>
  /** The one thing to tell the person about their changes, null while there is nothing to tell. */
  readonly notice: Stream.Stream<PanelNotice | null>
}

type State = SubscriptionRef.SubscriptionRef<PanelState>

/** One per connection and panel, so two views of a tab show a change at once and their calls keep one order. */
const sessions = new WeakMap<TransportClient, Map<string, State>>()

/** How long the first values may take before nothing is drawn as nothing. */
const patience = '3 seconds'
/** How long after a failure the same is tried again when nothing else says that it may work now. */
const retryAfter = '30 seconds'
/** Without an answer the server decides, at the first change. */
const rightsPatience = '5 seconds'

const until = (state: State, test: (state: PanelState) => boolean) => SubscriptionRef.changes(state).pipe(Stream.filter(test), Stream.runHead, Effect.asVoid)

const isConnected = (client: TransportClient) => Effect.map(Stream.runHead(client.status), Option.contains('connected'))

/** Follows the panel while there is a connection, and again when the plugins changed or after a while when it failed. */
const follow = Effect.fnUntraced(function* (client: TransportClient, at: PanelPlace, state: State) {
  const generation = yield* SubscriptionRef.make<string | undefined>(undefined)
  yield* client.generations.pipe(
    Stream.runForEach(({ id }) => SubscriptionRef.set(generation, String(id))),
    Effect.forkScoped,
  )
  const watch = Effect.gen(function* () {
    while (true) {
      // Before the watch starts, so plugins that change while it fails are not missed.
      const seen = SubscriptionRef.getUnsafe(generation)
      const error: PanelError | undefined = yield* client.stream(sharedPanelsWatch, at).pipe(
        Stream.runForEach(element => SubscriptionRef.update(state, now => received(now, element))),
        Effect.match({ onFailure: failure => failure, onSuccess: () => undefined }),
      )
      yield* SubscriptionRef.update(state, now => unfollowed(now, error))
      const otherPlugins = SubscriptionRef.changes(generation).pipe(
        Stream.filter(id => id !== seen),
        Stream.runHead,
      )
      yield* Effect.raceFirst(otherPlugins, Effect.sleep(retryAfter))
    }
  })
  // The client asks again by itself after a drop. The watch is still started anew here, so that its first element is
  // always read after this state knows of the new connection, and never counts for the one before.
  yield* client.status.pipe(
    Stream.map(status => status === 'connected'),
    Stream.changes,
    Stream.tap(connected => SubscriptionRef.update(state, now => connection(now, connected))),
    Stream.switchMap(connected => (connected ? Stream.fromEffectDrain(watch) : Stream.empty)),
    Stream.runDrain,
  )
})

const isAccess = Schema.is(Schema.Struct({ enforced: Schema.Boolean, rights: Schema.Array(Schema.String) }))

/** Asks once whether the person may write in the thread. Only a clear "no" counts. */
const askRights = Effect.fnUntraced(function* (client: TransportClient, thread: string, state: State) {
  yield* until(state, now => now.fresh)
  const access = yield* client
    .invokeById('threads.access', { thread }, { readOnly: true, maxAge: 10_000 })
    .pipe(Effect.timeoutOption(rightsPatience), Effect.orElseSucceed(Option.none))
  const mayWrite = !(Option.isSome(access) && isAccess(access.value) && access.value.enforced && !access.value.rights.includes('queue'))
  yield* SubscriptionRef.update(state, now => rights(now, mayWrite))
})

const sendCall = Effect.fn('shared-panel send')(function* (client: TransportClient, at: PanelPlace, writer: string, state: State, call: Call) {
  yield* Effect.annotateCurrentSpan({ kind: at.kind, count: call.count, changes: call.changes.size })
  const answer = client.invoke(sharedPanelsSet, { ...at, changes: wireChanges(call), write: { client: writer, count: call.count } }).pipe(
    Effect.match({
      onSuccess: saved => (now: PanelState) => answered(now, call, saved),
      onFailure: error => (now: PanelState) => refused(now, call, error),
    }),
  )
  // The client keeps a change that is asked for without a connection and sends it later as if it was new, and then it
  // would win over a newer one. So the call ends here when the connection goes, and is sent again as a lost one.
  const dropped = client.status.pipe(
    Stream.filter(status => status !== 'connected'),
    Stream.runHead,
    Effect.as((now: PanelState) => refused(now, call, new Disconnected({ message: 'the connection dropped' }))),
  )
  yield* SubscriptionRef.update(state, yield* Effect.raceFirst(dropped, answer))
})

/** Sends what waits, one call at a time. */
const sendAll = Effect.fnUntraced(function* (client: TransportClient, at: PanelPlace, state: State) {
  const writer = Intent.fresh()
  while (true) {
    yield* until(state, now => isReady(now) || now.paused)
    const { paused, fulls } = SubscriptionRef.getUnsafe(state)
    if (paused) {
      yield* Effect.raceFirst(
        until(state, now => !now.paused),
        Effect.sleep(retryAfter),
      )
      yield* SubscriptionRef.update(state, now => ({ ...now, paused: false }))
    } else if (yield* isConnected(client)) {
      const call = yield* SubscriptionRef.modify(state, take)
      if (call !== undefined) yield* sendCall(client, at, writer, state, call)
    } else {
      // The connection went and this state does not know it yet.
      yield* until(state, now => !now.connected || now.fulls > fulls)
    }
  }
})

/** Runs until no view is open and nothing waits, longer than the view that started it: closing one loses no change. */
const runSession = (client: TransportClient, at: PanelPlace, state: State, end: Effect.Effect<void>) =>
  Effect.gen(function* () {
    yield* Effect.forkScoped(follow(client, at, state))
    yield* Effect.forkScoped(askRights(client, at.thread, state))
    yield* Effect.forkScoped(sendAll(client, at, state))
    yield* Effect.forkScoped(Effect.andThen(Effect.sleep(patience), SubscriptionRef.update(state, waitedLong)))
    let ended = false
    while (!ended) {
      yield* until(state, isIdle)
      // A view may have opened since, and then the session goes on.
      ended = yield* SubscriptionRef.modify(state, now => (isIdle(now) ? [true, { ...now, ended: true }] : [false, now]))
    }
    yield* end
  }).pipe(Effect.scoped)

/** Counts one more view of the panel, and starts its session when there is none. */
const join = Effect.fnUntraced(function* (client: TransportClient, at: PanelPlace) {
  const mine = sessions.get(client) ?? new Map<string, State>()
  sessions.set(client, mine)
  const name = JSON.stringify([at.thread, at.kind, at.id])
  while (true) {
    const made = yield* SubscriptionRef.make(emptyPanel)
    const state = mine.get(name) ?? made
    mine.set(name, state)
    const joined = yield* SubscriptionRef.modify(state, now => (now.ended ? [false, now] : [true, { ...now, views: now.views + 1 }]))
    const forget = Effect.sync(() => {
      if (mine.get(name) === state) mine.delete(name)
    })
    if (joined && state === made) yield* Effect.forkDetach(runSession(client, at, state, forget))
    if (joined) return state
    yield* forget
  }
})

/**
 * Opens a panel whose values everybody who looks at it shares (`sharePanel` declares its kind on the server). A change
 * is shown at once; saving it, sending it again after a lost connection and giving way to a newer one happen here.
 */
export const openSharedPanel = Effect.fnUntraced(function* (at: PanelPlace): Effect.fn.Return<SharedPanel, never, KernelClient | Scope.Scope> {
  // The page's one connection: two islands that show the same panel share its session.
  const client = Connection.of(yield* KernelClient)
  const state = yield* Effect.acquireRelease(join(client, at), joined => SubscriptionRef.update(joined, now => ({ ...now, views: now.views - 1 })))

  const change = Effect.fnUntraced(function* (key: string, value: Schema.Json | undefined, pressed: boolean) {
    const connected = yield* isConnected(client)
    yield* SubscriptionRef.update(state, now =>
      changed(now, key, { ...(value === undefined ? {} : { value }), held: !pressed || !connected || !isLive(now) }, pressed),
    )
  })
  return {
    values: SubscriptionRef.changes(state).pipe(
      Stream.map(shownValues),
      Stream.changesWith((one, two) => Equal.equals(one, two)),
    ),
    set: (key, value, options) => change(key, value, options?.pressed ?? true),
    remove: (key, options) => change(key, undefined, options?.pressed ?? true),
    notice: SubscriptionRef.changes(state).pipe(
      Stream.map(noticeOf),
      Stream.changesWith((one, two) => Equal.equals(one, two)),
    ),
  }
})
