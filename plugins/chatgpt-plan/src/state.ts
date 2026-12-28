import { processState } from '@notrecode/kernel/process-state'
import type { SecretsShape } from '@notrecode/runtime-contracts/secrets'
import { type Deferred, Option, type Redacted, Ref, Semaphore } from 'effect'
import type { PlanError, PlanSession } from './shared.ts'
import type { SignIn } from './sign-in.ts'

/** A set the store refused, and the refresh token the store held when it was made: only that one is ever replaced by it. */
export interface Unsaved {
  readonly session: PlanSession
  readonly from: Redacted.Redacted<string> | null
}

/** `settled` says whether the verified sign-in was kept, once that is known, so whoever finished it can answer what holds now. */
export interface Attempt {
  /** The sign-in that waits, whichever load of the plugin started it. */
  readonly signIn: SignIn
  readonly settled: Deferred.Deferred<boolean>
}

/**
 * What every load of this plugin shares while it works on one secret store. A reload sets the new load up before the old
 * one has ended, so both can renew, keep and sign out for a while: they take the same turns and see the same sign-in.
 */
export interface PlanState {
  /** One change of the tokens at a time. */
  readonly lock: Semaphore.Semaphore
  /** Starting, keeping and signing out take turns. */
  readonly turn: Semaphore.Semaphore
  /** A renewed or cleared set the store refused: the next try stores it. */
  readonly pending: Ref.Ref<Option.Option<Unsaved>>
  /** Set when a withdrawal was not confirmed: its token is gone from the saved set, so no later sign-out can confirm it. */
  readonly withdrawalUnconfirmed: Ref.Ref<boolean>
  readonly waiting: Ref.Ref<Attempt | null>
  readonly problem: Ref.Ref<PlanError | null>
  /** How many loads use it now. */
  readonly loads: Ref.Ref<number>
}

export const makePlanState = (): PlanState => ({
  lock: Semaphore.makeUnsafe(1),
  turn: Semaphore.makeUnsafe(1),
  pending: Ref.makeUnsafe<Option.Option<Unsaved>>(Option.none()),
  withdrawalUnconfirmed: Ref.makeUnsafe(false),
  waiting: Ref.makeUnsafe<Attempt | null>(null),
  problem: Ref.makeUnsafe<PlanError | null>(null),
  loads: Ref.makeUnsafe(0),
})

const states = processState({ key: '@notrecode/chatgpt-plan/state#states', make: () => new WeakMap<SecretsShape, Map<string, PlanState>>() })

/** The state of one secret store and one sign-in address, the same for every load in this process. */
export const planStateOf = (store: SecretsShape, auth: string): PlanState => {
  const known = states.get(store) ?? new Map<string, PlanState>()
  states.set(store, known)
  const state = known.get(auth) ?? makePlanState()
  known.set(auth, state)

  return state
}
