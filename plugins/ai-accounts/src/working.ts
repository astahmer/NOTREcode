import { Kernel } from '@notrecode/kernel/kernel-service'
import { runsList, runsWatch } from '@notrecode/runs/contracts'
import { Effect, Option, Stream } from 'effect'
import { type AccountChange, AccountStoreFailure } from './contracts.ts'
import type { Store } from './store.ts'

/**
 * Which threads each account works for now: the threads with a run still going, under the account each was last routed
 * to. A kernel without runs has nothing going.
 */
export const workingNow = (store: Pick<Store, 'routed'>) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const byAccount = new Map<string, Set<string>>()
    if (Option.isNone(yield* Effect.option(kernel.operation(runsList.id)))) return byAccount
    const active = yield* kernel.invoke(runsList, { states: ['queued', 'running', 'waiting', 'parked'], limit: 500 })
    const threads = [...new Set(active.flatMap(run => (run.threadId === null ? [] : [run.threadId])))]
    for (const row of yield* store.routed(threads)) byAccount.set(row.account_id, (byAccount.get(row.account_id) ?? new Set()).add(row.thread_id))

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
export const workingChanges = (store: Pick<Store, 'routed'>): Stream.Stream<AccountChange, never, Kernel> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const kernel = yield* Kernel
      if (Option.isNone(yield* Effect.option(kernel.operation(runsWatch.id)))) return Stream.empty
      const first = yield* workingNow(store)

      return kernel.stream(runsWatch, { fromNow: true }).pipe(
        Stream.filter(entry => entry.event._tag === 'Lifecycle'),
        Stream.mapAccumEffect(
          () => first,
          last =>
            Effect.map(workingNow(store), next => {
              const accounts = new Set([...last.keys(), ...next.keys()])
              const changed = [...accounts].filter(account => !sameThreads(last.get(account), next.get(account)))
              return [next, changed.map((account): AccountChange => ({ account, change: 'working' }))] as const
            }),
        ),
      )
    }),
  ).pipe(Stream.catchCause(() => Stream.empty))
