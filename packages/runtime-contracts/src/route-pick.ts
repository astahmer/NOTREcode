import { Equal, Schema } from 'effect'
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

const isRecord = (value: Schema.Json | undefined): value is { readonly [key: string]: Schema.Json } =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const unmarked = ({ model, account, effort }: PayingRoute): PayingRoute => ({ model, account, effort })

/** The built-in runtimes whose CLI takes one of its provider's own model ids, never a `provider/model` pair (OpenCode's does). */
const nativeModelRuntimes: ReadonlySet<string> = new Set(['claude-code', 'codex', 'copilot', 'vibe', 'antigravity'])

export const RoutePick = {
  unmarked,
  ownsModelNamespace: (runtime: string) => nativeModelRuntimes.has(runtime),
  /** Whether a runtime's CLI can take a model id: its own namespace always fits, another provider's only where the CLI takes pairs. */
  runtimeTakes: (runtime: string, model: string) =>
    !nativeModelRuntimes.has(runtime) || !(model.startsWith(`${runtime}/`) ? model.slice(runtime.length + 1) : model).includes('/'),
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
   * `stated` for a stored value of any shape, as a settings file holds it: a route someone other than a person writes says
   * a person picked it only where the file already said so of the same choice.
   */
  kept: (before: Schema.Json | undefined, after: Schema.Json): Schema.Json => {
    if (!isRecord(after) || !('pickedBy' in after)) return after
    const { pickedBy, ...choice } = after
    if (!isRecord(before) || !Equal.equals(before['pickedBy'], pickedBy)) return choice

    return ['model', 'account', 'effort'].every(field => Equal.equals(before[field] ?? null, after[field] ?? null)) ? after : choice
  },
  /**
   * A pick as the page takes it, after the one it shows: a person's account stays theirs beside a new model or effort.
   * Any other account that came along is nobody's pick.
   */
  still: <Pick extends { readonly account: string | null; readonly pickedBy?: 'person' }>(
    pick: Pick,
    before: { readonly account: string | null; readonly pickedBy?: 'person' } | null,
  ): Pick => (before?.pickedBy === 'person' && pick.account === before.account ? { ...pick, pickedBy: 'person' } : pick),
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
