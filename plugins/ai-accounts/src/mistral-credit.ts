import type { Account } from './contracts.ts'
import { QuotaLanes } from './quota-lanes.ts'

/** Which accounts are billed to Mistral's API credit, and which of an account's two lanes the person lets threads use. */
export class MistralCredit {
  /** An API-key account whose key is billed to Mistral's API credit. */
  static readonly bills = (account: Account) => account.kind === 'api' && account.provider === 'mistral'

  /** No person turned this account's API credit on (it is off by default): nothing may be billed to its key, whatever asks. */
  static readonly isOff = (account: Account) => MistralCredit.bills(account) && account.spendCredit !== true

  static readonly offHint = (account: Account) => `enable it with notre accounts update ${account.id} --spend-credit`

  /** A person keeps threads off this account's Vibe & Studio allowance. On by default. */
  static readonly vibeIsOff = (account: Account) => MistralCredit.bills(account) && account.runVibe === false

  /** Whether threads may use one of the lanes its provider bills on this account (`QuotaLanes.declaredLanes`). */
  static readonly laneIsOff = (account: Account, lane: string) =>
    QuotaLanes.covers(lane, 'vibe') ? MistralCredit.vibeIsOff(account) : MistralCredit.isOff(account)

  /**
   * Why no Vibe turn may start, or null. The allowance is read with the API key and spent by the Vibe CLI's own login,
   * and nothing recorded says which login spends which account's: so one switched-off Vibe lane holds every Vibe turn,
   * whatever pays for it, rather than let one through on a guess.
   */
  static readonly vibeRefusal = (accounts: ReadonlyArray<Account>) => {
    const off = accounts.find(MistralCredit.vibeIsOff)
    return off === undefined
      ? null
      : {
          reason: `Vibe is off on ${off.id}`,
          hint: `Enable it with notre accounts update ${off.id} --run-vibe. To stop only one of several Vibe sign-ins, leave it on and use notre accounts disable <account>.`,
        }
  }
}
