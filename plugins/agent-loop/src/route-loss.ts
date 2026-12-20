import { Kernel } from '@notrecode/kernel/kernel-service'
import { modelsList, providerOf } from '@notrecode/models/contracts'
import { runsList } from '@notrecode/runs/contracts'
import type { AccountChoice } from '@notrecode/runtime-contracts/account-choice'
import type { RouteMove } from '@notrecode/runtime-contracts/route-pick'
import { Effect, Option, Schema } from 'effect'
import type { AgentRoute, RouteLoss, ThreadModelRoute } from './contracts.ts'
import { activeStates } from './contributions/run-common.ts'

/** What this check reads of `models.payers` and `models.fallbacks.get`, by id: the models plugin's runtime stays its own. */
const PayerIds = Schema.Array(Schema.Struct({ id: Schema.String }))
const FallbackChains = Schema.Array(Schema.Array(Schema.String))

/**
 * Why a remembered route can no longer run here: the account it names is not among its provider's payers any more, or
 * its provider's complete list does not name this one. Only evidence refuses: a read that fails (no models plugin, a provider
 * that lists nothing) leaves the route usable, and its call fails or answers as it would have.
 */
export const routeLoss = Effect.fn('route loss')(function* (route: ThreadModelRoute) {
  const kernel = yield* Kernel
  const provider = providerOf(route.model)
  if (route.account !== null) {
    const payers = yield* Effect.option(kernel.invokeEncoded('models.payers', { provider }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(PayerIds))))
    if (Option.isSome(payers) && !payers.value.some(payer => payer.id === route.account)) return Option.some<RouteLoss>('account-removed')
  }
  // Only a list its provider marks complete says a model is gone: an aggregator, a local or OpenAI-compatible server and
  // the scripted provider serve names they never list, so their remembered route runs and their own error comes back.
  const listed = yield* Effect.option(kernel.invoke(modelsList, { provider, read: true }))
  const complete = Option.getOrElse(listed, () => []).filter(model => model.completeList === true)
  if (complete.length > 0 && !complete.some(model => model.id === route.model)) return Option.some<RouteLoss>('model-retired')

  return Option.none<RouteLoss>()
})

/** Whether a configured fallback chain (`models.fallbacks`) starts with `model`: then the chain decides, not the refusal. */
export const fallbackCovers = Effect.fn('fallback covers')(function* (model: string) {
  const kernel = yield* Kernel
  const chains = yield* kernel.invokeEncoded('models.fallbacks.get', {}).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(FallbackChains)),
    Effect.orElseSucceed((): ReadonlyArray<ReadonlyArray<string>> => []),
  )

  return chains.some(chain => chain[0] === model)
})

/** What this choice reads of `models.routes`: the calls it would make, in order, and the accounts it skips with why. */
const Plan = Schema.Struct({
  attempts: Schema.Array(Schema.Struct({ route: Schema.Number })),
  skipped: Schema.Array(Schema.Struct({ account: Schema.String, route: Schema.Number, reason: Schema.String, until: Schema.NullOr(Schema.Number) })),
})

/** The CLI route a native agent's turn runs on, and what it moved past. */
interface HarnessMove {
  readonly harness: string
  readonly model: string
  readonly movedFrom: RouteMove
}

const skipWords = (skip: (typeof Plan.Type)['skipped'][number]) =>
  `${skip.account} ${skip.reason}${skip.until === null ? '' : ` until ${new Date(skip.until).toISOString().slice(0, 16)}Z`}`

/**
 * The CLI route that runs the next turn of an agent on the native loop, or none when the turn stays native (ask
 * sfp94rvk). `models.routes` plans the agent's API and CLI routes as one list, by the same account rules; its first call
 * decides. A plan nobody can read, or one with no call left, keeps the turn native, where the refusal names the way out.
 * A CLI turn still running on the thread is joined, whatever the plan says now.
 */
export const harnessMove = Effect.fn('harness move')(function* (
  agent: { readonly model: string | undefined; readonly account: AccountChoice | undefined; readonly fallbacks: ReadonlyArray<AgentRoute> },
  threadId: string,
) {
  const { model } = agent
  const enabled = agent.fallbacks.filter(route => route.enabled !== false)
  const onHarness = enabled.flatMap(route => (route.harness === undefined ? [] : [{ harness: route.harness, model: route.model }]))
  if (model === undefined || onHarness.length === 0) return Option.none<HarnessMove>()
  const kernel = yield* Kernel
  const running = yield* Effect.forEach(onHarness, route =>
    kernel.invoke(runsList, { kind: `agent.external.${route.harness}`, threadId, states: [...activeStates], limit: 1 }).pipe(
      Effect.map(runs => (runs.length > 0 ? [route] : [])),
      Effect.orElseSucceed(() => []),
    ),
  )
  const joined = running.flat()[0]
  if (joined !== undefined) return Option.some<HarnessMove>({ ...joined, movedFrom: { model, why: '' } })

  const own: AgentRoute = agent.account === undefined ? { model } : { model, account: agent.account }
  const routes = [own, ...enabled]
  const asked = routes.map(route => (route.account === undefined ? { model: route.model } : { model: route.model, account: route.account }))
  const plan = yield* Effect.option(kernel.invokeEncoded('models.routes', { routes: asked }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Plan))))
  const at = Option.getOrUndefined(plan)?.attempts[0]?.route
  const taken = at === undefined ? undefined : routes[at]
  if (Option.isNone(plan) || at === undefined || taken?.harness === undefined) return Option.none<HarnessMove>()
  const why = [...new Set(plan.value.skipped.filter(skip => skip.route < at).map(skipWords))].join(', ')

  return Option.some<HarnessMove>({ harness: taken.harness, model: taken.model, movedFrom: { model, why } })
})
