import { Kernel } from '@notrecode/kernel/kernel-service'
import { type RunSummary, runsList, runsWatch } from '@notrecode/runs/contracts'
import { threadsPlacementFacts } from '@notrecode/threads/facts'
import { ThreadSections } from '@notrecode/threads/thread-sections'
import { Effect, Option, Schema, Stream } from 'effect'
import { type AccountChange, AccountKind, AccountStoreFailure } from './contracts.ts'
import type { Store } from './store.ts'

/** External agent id → the kind of account it runs as (`ai-accounts.agents`). */
type AgentKinds = Readonly<Record<string, string>>

const externalPrefix = 'agent.external.'

/** The kind of account a CLI's run (its turn or its background work) runs as; `undefined` for any other run. */
const accountKindOf = (run: string, agents: AgentKinds) =>
  run.startsWith(externalPrefix) ? agents[run.slice(externalPrefix.length).replace(/\.background$/u, '')] : undefined

/** What a CLI's run says it ran as: the kind of account, the account, and when the run last moved. */
const ranAs = (run: RunSummary, agents: AgentKinds) => {
  const kind = accountKindOf(run.kind, agents)
  return kind === undefined || run.agent?.account === undefined ? null : { kind, account: run.agent.account, at: run.updatedAt }
}
type RanAs = NonNullable<ReturnType<typeof ranAs>>

/**
 * The account that answered in place of the one a person chose, which routing never overwrites: the one the thread's
 * last CLI turn ran as, when that turn moved since the choice. `null` when the routed account is the one in use.
 */
const standInFor = (row: { readonly kind: string; readonly account_id: string; readonly pinned: number; readonly pinned_at: number }, ran: RanAs | null) =>
  row.pinned === 1 && ran !== null && ran.kind === row.kind && ran.at >= row.pinned_at && ran.account !== row.account_id ? ran.account : null

/** The accounts of one thread (`accounts.thread`), with the stand-in of a chosen one. Runs are read only when one is chosen. */
const threadAccounts = Effect.fn('thread accounts read')(function* (store: Pick<Store, 'routedFor'>, agents: AgentKinds, thread: string) {
  const rows = yield* store.routedFor(thread)
  const last = rows.some(row => row.pinned === 1) ? yield* lastRanAs(thread, agents) : null

  return rows.flatMap(row => {
    if (!Schema.is(AccountKind)(row.kind)) return []
    const entry = { kind: row.kind, account: row.account_id, pinned: row.pinned === 1 }
    const standIn = standInFor(row, last)
    return [standIn === null ? entry : { ...entry, standIn }]
  })
})

/** The thread's last CLI turn; `null` without one, and in a kernel without runs. */
const lastRanAs = Effect.fn('thread account last run')(function* (thread: string, agents: AgentKinds) {
  const kernel = yield* Kernel
  if (Option.isNone(yield* Effect.option(kernel.operation(runsList.id)))) return null
  const kinds = Object.keys(agents).map(agent => `${externalPrefix}${agent}`)
  // The choice is still worth showing when the runs cannot be read.
  const runs = yield* kernel.invoke(runsList, { threadId: thread, kinds, limit: 1 }).pipe(Effect.orElseSucceed(() => []))

  return runs[0] === undefined ? null : ranAs(runs[0], agents)
})

/**
 * Of the threads with a run still going, the ones that work: the state the thread list, `threads.counts` ("N at work") and
 * the subagent rows read (`threads.placementFacts`), so a parked thread counts nowhere. A kernel without threads reads
 * the runs by the same rule.
 */
const atWork = Effect.fn('account threads at work')(function* (going: ReadonlyArray<RunSummary>) {
  const kernel = yield* Kernel
  const threads = [...new Set(going.flatMap(run => (run.threadId === null ? [] : [run.threadId])))]
  if (threads.length === 0) return new Set<string>()
  if (Option.isNone(yield* Effect.option(kernel.operation(threadsPlacementFacts.id))))
    return new Set(going.flatMap(run => (run.threadId !== null && ThreadSections.runRowState(run) === 'working' ? [run.threadId] : [])))
  const { facts } = yield* kernel.invoke(threadsPlacementFacts, { threads })

  return new Set(facts.flatMap(fact => (fact.state === 'working' ? [fact.thread] : [])))
})

/**
 * Which threads work on each account now: the threads at work, each under the account its going turn was routed to. A
 * thread that ran on several kinds of account counts under the one its CLI runs as now, or the one that serves the model
 * NOTREcode's own agent runs. A kernel without runs has nothing going.
 */
const workingNow = (store: Pick<Store, 'routed'>, agents: AgentKinds) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const byAccount = new Map<string, Set<string>>()
    if (Option.isNone(yield* Effect.option(kernel.operation(runsList.id)))) return byAccount
    const going = yield* kernel.invoke(runsList, { states: ['queued', 'running', 'waiting', 'parked'], limit: 500 })
    const working = yield* atWork(going)
    const kinds = new Map<string, Set<string>>()
    const providers = new Map<string, string>()
    const ran = new Map<string, RanAs>()
    for (const run of going) {
      if (run.threadId === null) continue
      const kind = accountKindOf(run.kind, agents)
      if (kind !== undefined) kinds.set(run.threadId, (kinds.get(run.threadId) ?? new Set()).add(kind))
      const as = ranAs(run, agents)
      // The list is newest first: the thread's latest run says which account answers now.
      if (as !== null && !ran.has(run.threadId)) ran.set(run.threadId, as)
      const provider = run.agent?.model?.split('/')[0]
      if (provider !== undefined) providers.set(run.threadId, provider)
    }
    const routes = Map.groupBy(yield* store.routed([...working]), row => row.thread_id)
    for (const [thread, rows] of routes) {
      const running = kinds.get(thread)
      // NOTREcode's own agent names a model, not a kind of account: its thread counts once, as a thread row names it.
      const serving = running === undefined ? [rows.find(row => row.provider === providers.get(thread)) ?? rows[0]] : rows.filter(row => running.has(row.kind))
      for (const row of serving) {
        if (row === undefined) continue
        const account = standInFor(row, ran.get(thread) ?? null) ?? row.account_id
        byAccount.set(account, (byAccount.get(account) ?? new Set()).add(thread))
      }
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
 * account's count as it was, so no view reads `accounts.working` again for them.
 */
const workingChanges = (store: Pick<Store, 'routed'>, agents: AgentKinds): Stream.Stream<AccountChange, never, Kernel> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const kernel = yield* Kernel
      if (Option.isNone(yield* Effect.option(kernel.operation(runsWatch.id)))) return Stream.empty
      const first = yield* workingNow(store, agents)

      return kernel.stream(runsWatch, { fromNow: true }).pipe(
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
  ).pipe(Stream.catchCause(() => Stream.empty))

/** Which account a thread runs as: one thread's (`accounts.thread`), and every account's threads at work with their changes. */
export class AccountUse {
  static readonly ofThread = threadAccounts
  static readonly working = workingNow
  static readonly changes = workingChanges
}
