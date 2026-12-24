import { Schema } from 'effect'
import type { ReasoningEffort } from './reasoning-effort.ts'

/**
 * Who picked the account a thread's route names. Only a person's pick binds later turns to that account; an account a
 * call or a delegation named holds for the turn it started, and the thread follows account routing after it.
 */
export const RoutePickedBy = Schema.Literals(['person'])

/**
 * The route a turn did not run on: the agent's own model, and each account skipped before the one that runs it, with why.
 * It rides from the choice to the thread's model line, so a person reads which route was taken and what was wrong.
 */
export const RouteMove = Schema.Struct({ model: Schema.String, why: Schema.String })
export type RouteMove = typeof RouteMove.Type

/** A thread's route as every plugin that stores or reads `agent-loop.modelRoute` spells it. */
interface PayingRoute {
  readonly model: string
  readonly account: string | null
  readonly effort: ReasoningEffort | null
  readonly pickedBy?: 'person'
}

const sameChoice = (left: PayingRoute, right: PayingRoute) => left.model === right.model && left.account === right.account && left.effort === right.effort

const unmarked = ({ model, account, effort }: PayingRoute): PayingRoute => ({ model, account, effort })

export const RoutePick = {
  unmarked,
  /** The route without an account nobody picked. */
  free: (route: PayingRoute): PayingRoute => (route.pickedBy === 'person' || route.account === null ? route : { ...route, account: null }),
  /**
   * The route a call names, read against the one its thread keeps: the same choice is the kept one, with who picked it
   * (a composer sends the thread's route with every turn). Only a person's call may say that a person picked.
   */
  stated: <Kept extends PayingRoute>(input: { readonly route: PayingRoute; readonly kept: Kept | undefined; readonly person: boolean }) => {
    if (input.kept !== undefined && sameChoice(input.route, input.kept)) return input.kept
    return input.person ? input.route : unmarked(input.route)
  },
  /**
   * What a person's save keeps: the account is their pick when they named it, or when it differs from the one before. A
   * new model or effort beside an account they never picked leaves it unpicked.
   */
  saved: (route: PayingRoute, before: PayingRoute | null): PayingRoute => {
    if (route.account === null) return unmarked(route)
    const picked = route.pickedBy === 'person' || route.account !== before?.account || before.pickedBy === 'person'
    return picked ? { ...route, pickedBy: 'person' } : route
  },
}
