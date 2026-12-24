import type { Account } from './contracts.ts'

/** Which accounts are billed to Mistral's API credit, and whether the person lets them spend it. */
export class MistralCredit {
  /** An API-key account whose key is billed to Mistral's API credit. */
  static readonly bills = (account: Account) => account.kind === 'api' && account.provider === 'mistral'

  /** The person turned this account's API credit off: nothing may be billed to its key, whatever asks. */
  static readonly isOff = (account: Account) => account.spendCredit === false

  static readonly offHint = (account: Account) => `turn it on with notre accounts update ${account.id} --spend-credit`
}
