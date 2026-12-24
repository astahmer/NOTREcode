import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { threadsFacts } from '@notrecode/threads/facts'
import { Effect } from 'effect'
import { accountsList, accountsThread } from './contracts.ts'

/**
 * The account a thread row names (`threads.facts`): the account the thread was last routed to that serves the model
 * its last turn ran, else the first routed one, as the route chip picks it. One read of the accounts for the page,
 * then one routed-accounts read per row that names a model.
 */
export const threadFactsContribution = whenLoaded(
  contribute(threadsFacts).finalize({
    name: 'ai-accounts-route',
    // After the agent loop fills the row's model (default band): `after` would reject the kernel when agent-loop is off.
    band: 'innermost',
    map: output =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const accounts = yield* kernel.invoke(accountsList, {}).pipe(Effect.orElseSucceed(() => []))
        const facts = yield* Effect.forEach(
          output.facts,
          facts =>
            facts.model === ''
              ? Effect.succeed(facts)
              : kernel.invoke(accountsThread, { thread: facts.thread }).pipe(
                  Effect.map(routed => {
                    const views = routed.accounts.flatMap(entry => accounts.filter(view => view.account.id === (entry.standIn ?? entry.account)))
                    const provider = facts.model.split('/')[0] ?? ''
                    const account = (views.find(view => view.account.provider === provider) ?? views[0])?.account
                    return { ...facts, account: account?.displayName ?? '' }
                  }),
                  Effect.orElseSucceed(() => facts),
                ),
          { concurrency: 8 },
        )

        return { facts }
      }).pipe(Effect.orElseSucceed(() => output)),
  }),
)
