import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, Option, Schema } from 'effect'
import type { Budget } from './contracts.ts'

const AccountRow = Schema.Struct({
  account: Schema.Struct({
    id: Schema.String,
    kind: Schema.String,
    provider: Schema.NullOr(Schema.String),
    enabled: Schema.Boolean,
    allowExtraUsage: Schema.Boolean,
    spendCredit: Schema.optionalKey(Schema.Boolean),
  }),
  quota: Schema.NullOr(Schema.Struct({ state: Schema.String, extraUsage: Schema.NullOr(Schema.Struct({ enabled: Schema.Boolean })) })),
})
type AccountRow = typeof AccountRow.Type
const decodeAccounts = Schema.decodeUnknownEffect(Schema.Array(AccountRow))
const decodeProviders = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ id: Schema.String, available: Schema.Boolean, keyVariable: Schema.NullOr(Schema.String) })),
)
const decodePayers = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ id: Schema.String })))
const decodeAgents = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      external: Schema.optionalKey(Schema.Boolean),
      enabled: Schema.optionalKey(Schema.Boolean),
      available: Schema.optionalKey(Schema.Boolean),
    }),
  ),
)

/** The account kind that pays for a command-line agent. */
const kindOf = (agent: string) => (agent === 'claude-code' ? 'claude' : agent)

/** What an account can spend beyond a subscription, or `undefined` when it is known to spend nothing. */
const spends = ({ account, quota }: AccountRow): string | undefined => {
  if (!account.enabled) return undefined
  if (account.kind === 'api') return account.provider === 'mistral' && account.spendCredit !== true ? undefined : `account ${account.id} pays with API credit`
  if (account.allowExtraUsage || quota?.extraUsage?.enabled === true) return `account ${account.id} can spend extra usage beyond its plan`
  if (quota === null || quota.state !== 'known' || quota.extraUsage === null) return `nobody can tell whether account ${account.id} can spend beyond its plan`
  return undefined
}

/**
 * The first way the calls a budget covers could be paid with money outside a subscription, or be paid by something
 * nobody can judge. A quota budget covers its one account; any other covers whatever runs in its scope, so every account
 * that is on, every model provider that has a key and every command-line agent that could run on its own sign-in.
 */
const reached = (budget: Budget) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const answers = (operationId: string) => Effect.map(Effect.option(kernel.operation(operationId)), Option.isSome)
    if (!(yield* answers('accounts.list'))) return 'the accounts that pay cannot be read here'
    const accounts = yield* Effect.flatMap(kernel.invokeEncoded('accounts.list', {}), decodeAccounts)
    if (budget.account !== undefined) {
      const covered = accounts.find(({ account }) => account.id === budget.account)
      return covered === undefined ? `account ${budget.account} is not known here` : spends(covered)
    }
    const paying = accounts.map(spends).find(reason => reason !== undefined)
    if (paying !== undefined) return paying

    if ((yield* answers('models.providers')) && (yield* answers('models.payers'))) {
      const providers = yield* Effect.flatMap(kernel.invokeEncoded('models.providers', {}), decodeProviders)
      for (const provider of providers.filter(({ available, keyVariable }) => available && keyVariable !== null)) {
        const payers = yield* Effect.flatMap(kernel.invokeEncoded('models.payers', { provider: provider.id }), decodePayers)
        if (payers.length === 0 || payers.some(({ id }) => !accounts.some(({ account }) => account.id === id)))
          return `models of ${provider.id} are paid with a key`
      }
    }
    if (!(yield* answers('agents.list'))) return undefined
    const agents = yield* Effect.flatMap(kernel.invokeEncoded('agents.list', {}), decodeAgents)
    const unsigned = agents.find(
      agent =>
        agent.external === true &&
        agent.enabled !== false &&
        agent.available !== false &&
        !accounts.some(({ account }) => account.enabled && account.kind === kindOf(agent.id)),
    )

    return unsigned === undefined ? undefined : `${unsigned.id} runs on its own sign-in, and nobody can tell what that can spend`
  }).pipe(Effect.catch(() => Effect.succeed('what the budget covers could not be read')))

/** Whether calls under a budget can cost money beyond a subscription: an agent never asks to raise such a budget. */
export class PaidCredit {
  static readonly spends = spends
  static readonly reached = reached
}
