import { defineOperation } from '@notrecode/kernel/operation'
import type { IslandEvents } from '@notrecode/web-plugin'
import { Option, Schema } from 'effect'
import { ModelId } from './contracts.ts'
import { ReasoningEffort, reasoningEfforts } from '@notrecode/runtime-contracts/reasoning-effort'
import { RoutePickedBy } from '@notrecode/runtime-contracts/route-pick'
import { settingKindKey } from '@notrecode/runtime-contracts/settings'

/**
 * What the model picker writes: the route a thread runs on (`agent-loop.modelRoute` at thread scope), what threads with
 * no pick start on (the same key at installation scope) and the fallback chains (`models.fallbacks`). Kept out of
 * `./contracts` so the page's boot does not carry them; the picker island loads them.
 */

/** A model, who pays for it (`null`: the best usable account) and how long it thinks (`null`: the provider decides). */
export const PickedRoute = Schema.Struct({
  // A settings form draws the model picker for it, as `plugins/models/src/settings.ts` already annotates its own route.
  model: ModelId.annotate({ [settingKindKey]: 'model' }),
  account: Schema.NullOr(Schema.NonEmptyString),
  effort: Schema.NullOr(ReasoningEffort),
  /** Set when a person picked the account: only then does it bind the thread's later turns. */
  pickedBy: Schema.optionalKey(RoutePickedBy),
})
export type PickedRoute = typeof PickedRoute.Type

/** Where a route is kept: one thread's own pick, or what every new thread with no pick of its own starts on. */
export const RouteTarget = Schema.Union([Schema.TaggedStruct('Thread', { thread: Schema.NonEmptyString }), Schema.TaggedStruct('Installation', {})])
export type RouteTarget = typeof RouteTarget.Type

/** `models.fallbacks`: each chain starts with the model asked for, then the models tried after it, in order. */
export const FallbackChains = Schema.Array(Schema.Array(Schema.String))
export type FallbackChains = typeof FallbackChains.Type

export class ModelSettingFailed extends Schema.TaggedError<ModelSettingFailed>()('ModelSettingFailed', {
  setting: Schema.String,
  message: Schema.String,
  /** What to change or do next. */
  hint: Schema.String,
}) {}

export const modelsRouteGet = defineOperation({
  id: 'models.route.get',
  kind: 'query',
  exposure: ['ui'],
  description:
    "The model route a thread's next turn runs on (its own pick, else its agent's model, else the model it last answered on while that may still run, else the installation's), or what threads with no pick start on; null when none is set.",
  input: Schema.Struct({ target: RouteTarget }),
  output: Schema.NullOr(PickedRoute),
  error: ModelSettingFailed,
})

/** An effort as a person picks it: `default` lets the provider decide. */
export const EffortChoice = Schema.Literals(['default', ...reasoningEfforts])
export type EffortChoice = typeof EffortChoice.Type

export const modelsRouteSet = defineOperation({
  id: 'models.route.set',
  kind: 'mutation',
  exposure: ['admin'],
  idempotent: true,
  description:
    'Sets the model, account and reasoning effort a thread runs on from its next turn, or what threads with no pick of their own start on; `route: null` takes the pick back out, `effort` alone keeps the model and account in effect and changes only how long it thinks. Answers the route now in effect. Run only when the user asked.',
  input: Schema.Union([
    Schema.Struct({ target: RouteTarget, route: Schema.NullOr(PickedRoute) }),
    Schema.Struct({ target: RouteTarget, effort: EffortChoice }),
  ]),
  output: Schema.NullOr(PickedRoute),
  error: ModelSettingFailed,
})

export const modelsFallbacksGet = defineOperation({
  id: 'models.fallbacks.get',
  kind: 'query',
  exposure: ['ui'],
  description: 'The fallback chains: for each model, the models a retryable failure moves the call to, in order.',
  input: Schema.Struct({}),
  output: FallbackChains,
  error: ModelSettingFailed,
})

export const modelsFallbacksSet = defineOperation({
  id: 'models.fallbacks.set',
  kind: 'mutation',
  asksAs: 'changes the fallback models',
  exposure: ['admin'],
  idempotent: true,
  description:
    "Replaces the installation's fallback chains (each chain: the model asked for, then the models tried after it); an empty list removes them. Answers the chains now kept. Run only when the user asked.",
  input: Schema.Struct({ chains: FallbackChains }),
  output: FallbackChains,
  error: ModelSettingFailed,
})

/**
 * What a model picker reports when a host mounts it for a target (`target`: a backlog item's Start agent, a title model
 * setting): the runtime, the model, who pays and the effort, `''` when unsaid. One contract for every target, so every
 * host reads `picker.applied` alike. `pickedBy` says the person picked the account; without it, the account came along.
 */
export const PickerPick = Schema.Struct({
  agent: Schema.String,
  model: Schema.String,
  effort: Schema.String,
  account: Schema.String,
  accountName: Schema.String,
  pickedBy: Schema.optionalKey(RoutePickedBy),
})
export type PickerPick = typeof PickerPick.Type

/** The pick a target picker reported (`IslandEvents.RunCommand` `picker.applied`), or none for another event. */
export const pickerPickOf = (event: IslandEvents): PickerPick | undefined => {
  if (event._tag !== 'RunCommand' || event.command !== 'picker.applied') return undefined
  return Option.getOrUndefined(Schema.decodeUnknownOption(PickerPick)(event.input))
}

const decodeEffort = Schema.decodeUnknownOption(ReasoningEffort)

/** The model route a pick names: the model, its account (`null` for any) and effort (`null` for the provider's default). */
export const routeOfPickerPick = (pick: PickerPick): PickedRoute | undefined => {
  if (pick.model === '') return undefined
  return {
    model: pick.model,
    account: pick.account === '' ? null : pick.account,
    effort: Option.getOrUndefined(decodeEffort(pick.effort)) ?? null,
  }
}
