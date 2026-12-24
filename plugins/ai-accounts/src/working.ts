import { onFollowing } from '@notrecode/kernel/following'
import { Kernel, KernelHandle } from '@notrecode/kernel/kernel-service'
import { type RunSummary, runsList, runsWatch } from '@notrecode/runs/contracts'
import { threadsPlacementFacts } from '@notrecode/threads/facts'
import { ThreadSections } from '@notrecode/threads/thread-sections'
import { Deferred, Effect, Fiber, Option, RcRef, Stream } from 'effect'
import { type AccountChange, AccountStoreFailure } from './contracts.ts'
import type { Store } from './store.ts'

/** External agent id → the kind of account it runs as (`ai-accounts.agents`). */
type AgentKinds = Readonly<Record<string, string>>

const externalPrefix = 'agent.external.'

/** The kind of account a CLI's run (its turn or its background work) runs as; `undefined` for any other run. */
const accountKindOf = (run: string, agents: AgentKinds) =>
  run.startsWith(externalPrefix) ? agents[run.slice(externalPrefix.length).replace(/\.background$/u, '')] : undefined

/**
 * Of the threads with a run still going, the ones that work: the state the thread list, `threads.counts` ("N running") and
 * the subagent rows read (`threads.placementFacts`), so a parked thread counts nowhere. A kernel without threads reads
 * the runs by the same rule.
 */
const atWork = Effect.fn('account threads running')(function* (going: ReadonlyArray<RunSummary>) {
  const kernel = yield* Kernel
  const threads = [...new Set(going.flatMap(run => (run.threadId === null ? [] : [run.threadId])))]
  if (threads.length === 0) return new Set<string>()
  if (Option.isNone(yield* Effect.option(kernel.operation(threadsPlacementFacts.id))))
    return new Set(going.flatMap(run => (run.threadId !== null && ThreadSections.runRowState(run) === 'working' ? [run.threadId] : [])))
  const { facts } = yield* kernel.invoke(threadsPlacementFacts, { threads })

  return new Set(facts.flatMap(fact => (fact.state === 'working' ? [fact.thread] : [])))
})

/**
 * Which threads work on each account now: the threads running, each under the account its going turn was routed to. A
 * thread that ran on several kinds of account counts under the one its CLI runs as now, or the one that serves the model
 * NOTREcode's own agent runs. A kernel without runs has nothing going.
 */
export const workingNow = (store: Pick<Store, 'routed'>, agents: AgentKinds) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const byAccount = new Map<string, Set<string>>()
    if (Option.isNone(yield* Effect.option(kernel.operation(runsList.id)))) return byAccount
    const going = yield* kernel.invoke(runsList, { states: ['queued', 'running', 'waiting', 'parked'], limit: 500 })
    const working = yield* atWork(going)
    const kinds = new Map<string, Set<string>>()
    const providers = new Map<string, string>()
    for (const run of going) {
      if (run.threadId === null) continue
      const kind = accountKindOf(run.kind, agents)
      if (kind !== undefined) kinds.set(run.threadId, (kinds.get(run.threadId) ?? new Set()).add(kind))
      const provider = run.agent?.model?.split('/')[0]
      if (provider !== undefined) providers.set(run.threadId, provider)
    }
    const routes = Map.groupBy(yield* store.routed([...working]), row => row.thread_id)
    for (const [thread, rows] of routes) {
      const running = kinds.get(thread)
      // NOTREcode's own agent names a model, not a kind of account: its thread counts once, as a thread row names it.
      const serving = running === undefined ? [rows.find(row => row.provider === providers.get(thread)) ?? rows[0]] : rows.filter(row => running.has(row.kind))
      for (const row of serving) if (row !== undefined) byAccount.set(row.account_id, (byAccount.get(row.account_id) ?? new Set()).add(thread))
    }

    return byAccount
  }).pipe(
    Effect.mapError(error =>
      error._tag === 'AccountStoreFailure'
        ? error
        : new AccountStoreFailure({
            message: `read the running turns: ${error._tag}`,
            hint: 'Check `notre runs list`, then open the status bar again.',
          }),
    ),
  )

const sameThreads = (left: ReadonlySet<string> | undefined, right: ReadonlySet<string> | undefined) =>
  (left?.size ?? 0) === (right?.size ?? 0) && [...(left ?? [])].every(thread => right?.has(thread) === true)

/**
 * A `working` change for each account whose threads differ after a run's lifecycle event, and none for the rest: a run
 * that starts or ends on a thread routed elsewhere, or a busy installation's tool calls and progress, leave every
 * account's count as it was, so no view reads `accounts.working` again for them. `followed` runs once no later event is
 * missed, or when there is none to follow.
 */
const workingChanges = (options: {
  readonly store: Pick<Store, 'routed'>
  readonly agents: AgentKinds
  readonly followed: Effect.Effect<void>
}): Stream.Stream<AccountChange, never, Kernel> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const { store, agents, followed } = options
      const kernel = yield* Kernel
      if (Option.isNone(yield* Effect.option(kernel.operation(runsWatch.id)))) return Stream.fromEffectDrain(followed)
      const first = yield* workingNow(store, agents)

      return kernel.stream(runsWatch, { fromNow: true }).pipe(
        onFollowing(runsWatch.id, followed),
        Stream.filter(entry => entry.event._tag === 'Lifecycle'),
        // Runs that move while one count is read wait as one follow-up.
        Stream.buffer({ capacity: 1, strategy: 'sliding' }),
        Stream.mapAccumEffect(
          () => first,
          last =>
            Effect.map(workingNow(store, agents), next => {
              const accounts = new Set([...last.keys(), ...next.keys()])
              const changed = [...accounts].filter(account => !sameThreads(last.get(account), next.get(account)))
              return [next, changed.map((account): AccountChange => ({ account, change: 'working' }))] as const
            }),
        ),
      )
    }),
  ).pipe(Stream.catchCause(() => Stream.fromEffectDrain(options.followed)))

/**
 * `workingChanges` followed once for every open page, each change handed to `found`: ten pages cost the reading of one.
 * The effect it answers joins a page: it starts the reading for the first one, returns once no later event is missed, and
 * the reading stops when the last page's scope closes.
 *
 * It runs as this plugin, never as the page that happens to come first: a page with fewer rights would otherwise decide
 * what every other page hears. A change names an account and no thread, so it tells a page nothing it may not read.
 */
export const shareWorkingChanges = Effect.fn('account working changes share')(function* (options: {
  readonly store: Pick<Store, 'routed'>
  readonly agents: AgentKinds
  readonly found: (change: AccountChange) => Effect.Effect<unknown>
}) {
  const { store, agents, found } = options
  const handle = yield* KernelHandle
  const own = yield* Effect.context()
  const shared = yield* RcRef.make({
    acquire: Effect.gen(function* () {
      const followed = yield* Deferred.make<void>()
      const follow = Effect.flatMap(handle.ready, kernel =>
        workingChanges({ store, agents, followed: Effect.asVoid(Deferred.succeed(followed, undefined)) }).pipe(
          Stream.runForEach(found),
          Effect.provideService(Kernel, kernel),
        ),
      )
      const follower = yield* Effect.acquireRelease(
        Effect.sync(() => Effect.runForkWith(own)(follow)),
        running => Fiber.interrupt(running),
      )
      yield* Deferred.await(followed)

      return follower
    }),
  })

  return Effect.gen(function* () {
    const follower = yield* RcRef.get(shared)
    if (follower.pollUnsafe() === undefined) return
    // It ended because the runs could not be read: a page opened after that starts another, for every page.
    yield* RcRef.invalidate(shared)
    yield* RcRef.get(shared)
  })
})
