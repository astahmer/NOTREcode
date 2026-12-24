import type { ExternalAccountLease } from '@notrecode/agent-runtime-contracts/accounts'
import { Clock, Effect, Path } from 'effect'
import { type makeAccounts } from './accounts.ts'
import { type Account, localHost, type Skipped } from './contracts.ts'
import { MistralCredit } from './mistral-credit.ts'
import { QuotaLanes } from './quota-lanes.ts'
import { strictAccount } from './strict-quota.ts'

/**
 * A Vibe turn pays with the `vibe` CLI's own subscription first. Only once a subscription account is known spent does the
 * same CLI run on a Mistral API-key account, which bills that account's API credit: `spendCredit: false` stops it, and a
 * subscription that is missing or signed out is a sign-in to do, never a reason to bill a key.
 */

type VibeCredit =
  | { readonly _tag: 'Lease'; readonly lease: ExternalAccountLease }
  /** No key may pay: why each one was skipped, for the refusal the caller already has. */
  | { readonly _tag: 'None'; readonly skipped: ReadonlyArray<Skipped> }

/**
 * What the CLI starts with to bill `account`'s key: a home of its own, never the subscription's. A signed-in CLI refuses a
 * key unless its mechanism is named for the run, so the lease names it. The key travels as its reference, which the
 * spawn resolves.
 */
const environmentFor = (account: Account, home: string) => ({
  VIBE_HOME: home,
  VIBE_AUTH_MECHANISM: 'api_key',
  VIBE_CLI_OIDC_ENABLED: null,
  MISTRAL_API_KEY: account.secret,
})

export const makeVibeCredit = (deps: {
  readonly accounts: Pick<ReturnType<typeof makeAccounts>, 'list' | 'select' | 'makePrivateDirectory'>
  readonly path: Path.Path
  readonly profilesRoot: string
  readonly quotaTtlMs: number
  readonly stopBefore: number
}) => {
  /** The key account that may pay a Vibe turn now: `only` one, or the first `accounts.select` ranks. */
  const lease = Effect.fn('accounts vibe credit lease')(function* (input: { readonly exclude: ReadonlyArray<string>; readonly only?: string }) {
    const keys = (yield* deps.accounts.list({ kind: 'api', host: localHost })).filter(view => MistralCredit.bills(view.account))
    // The CLI picks its own model, so a key limited to named `mistral/*` ids cannot be shown to allow it.
    const limited = keys.flatMap(view =>
      view.account.models === undefined ? [] : [{ account: view.account.id, reason: `allows only ${view.account.models.join(', ')}` }],
    )
    const others = input.only === undefined ? [] : keys.map(view => view.account.id).filter(id => id !== input.only)
    const refused = [...limited.map(entry => entry.account), ...others]
    const selected = yield* deps.accounts
      .select({ kind: 'api', provider: 'mistral', host: localHost, exclude: [...new Set([...input.exclude, ...refused])], awaitReads: false })
      .pipe(Effect.result)
    if (selected._tag === 'Failure') {
      if (selected.failure._tag !== 'NoAccountAvailable') return yield* selected.failure
      const why = [...limited, ...selected.failure.skipped.filter(entry => !refused.includes(entry.account))]
      const none: VibeCredit = { _tag: 'None', skipped: input.only === undefined ? why : why.filter(entry => entry.account === input.only) }
      return none
    }
    const account = selected.success.account
    const home = deps.path.join(deps.profilesRoot, 'api', account.id)
    yield* deps.accounts.makePrivateDirectory(home).pipe(Effect.orDie)
    const view = keys.find(each => each.account.id === account.id)
    const strict =
      view === undefined
        ? null
        : strictAccount({ view, now: yield* Clock.currentTimeMillis, quotaTtlMs: deps.quotaTtlMs, stopBefore: deps.stopBefore, model: null })
    const found: VibeCredit = {
      _tag: 'Lease',
      lease: {
        account: account.id,
        environment: environmentFor(account, home),
        ownsHome: true,
        ...(strict?._tag === 'Eligible' && strict.quota !== 'known' ? { quota: strict.quota } : {}),
      },
    }

    return found
  })

  /** The same, only behind a subscription account a reading or the CLI's own refusal shows spent. */
  const afterSubscription = Effect.fn('accounts vibe credit fallback')(function* (input: { readonly exclude: ReadonlyArray<string> }) {
    const subscriptions = yield* deps.accounts.list({ kind: 'vibe', host: localHost, enabled: true })
    const now = yield* Clock.currentTimeMillis
    const spent = subscriptions.some(view => QuotaLanes.blockFor({ quota: view.quota, now, route: 'vibe' }) !== null)
    const none: VibeCredit = { _tag: 'None', skipped: [] }

    return spent ? yield* lease(input) : none
  })

  return { lease, afterSubscription }
}
