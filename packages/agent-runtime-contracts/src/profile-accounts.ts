import type { AccountChoice } from '@notrecode/runtime-contracts/account-choice'
import type { ExternalTurnInput } from './turn.ts'

/** What an agent says about who pays: its accounts, the CLI it runs on, and its fallbacks, which may name a CLI of their own. */
interface PayingAgent {
  readonly account?: AccountChoice | null
  readonly harness?: string | null
  readonly model: string | null
  readonly fallbacks?: ReadonlyArray<{ readonly model: string; readonly account?: AccountChoice; readonly harness?: string; readonly enabled?: boolean }>
}

/** The account a profile names for `runtime`: its own when it runs there, else its switched-on fallback on that CLI, `model`'s first. */
const choiceFor = (profile: PayingAgent, runtime: string, model: string | undefined): AccountChoice | null => {
  if (profile.harness === runtime || profile.model?.startsWith(`${runtime}/`) === true) return profile.account ?? null
  const onRuntime = (profile.fallbacks ?? []).filter(route => route.harness === runtime && route.enabled !== false)

  return (onRuntime.find(route => route.model === model) ?? onRuntime[0])?.account ?? null
}

/**
 * Who pays for a turn that carries an agent profile and names no account: the account the profile names for `runtime`,
 * on its own model or on a fallback that CLI runs. An account of one provider says nothing about a turn moved to another
 * CLI, so there it is left out. One id is that account only; several are the turn's `accounts`, leased in their order.
 */
export const accountsOfProfile = (profile: PayingAgent | undefined, runtime: string, model?: string): Pick<ExternalTurnInput, 'account' | 'accounts'> => {
  const account = profile === undefined ? null : choiceFor(profile, runtime, model)
  if (account === null) return {}
  if (typeof account === 'string') return { account }
  return account.ids.length === 1 && account.rest !== 'any' ? { account: account.ids[0] } : { accounts: account }
}
