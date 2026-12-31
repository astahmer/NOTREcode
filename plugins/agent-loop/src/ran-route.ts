import { Kernel } from '@notrecode/kernel/kernel-service'
import { providerOf } from '@notrecode/models/contracts'
import { modelsUnserved } from '@notrecode/models/contracts/serving'
import { runsGet } from '@notrecode/runs/contracts'
import { ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import { threadsGet } from '@notrecode/threads/contracts'
import { Effect, Option, Schema } from 'effect'
import { agentsList, type ThreadModelRoute } from './contracts.ts'
import { LastTurn } from './last-turn.ts'
import { ModelRecord } from './model-record.ts'
import { routeLoss } from './route-loss.ts'
import type { ResolvedAgent } from './settings.ts'
import type { ThreadSettings } from './thread-settings.ts'

/** What a run says about the model it ran on, in the words the thread's own record uses. */
interface Ran {
  readonly model: string
  readonly provider: string
  readonly effort: string | null
}

/** A route the thread already ran on, and the CLI that serves it; no `runtime`: the native loop. */
interface Followed {
  readonly route: ThreadModelRoute
  readonly runtime?: string
}

const decodeEffort = Schema.decodeUnknownOption(ReasoningEffort)
const AskedEffort = Schema.Struct({ reasoningEffort: Schema.optionalKey(Schema.NullOr(ReasoningEffort)) })
const decodeAsked = Schema.decodeUnknownOption(AskedEffort)

const externalPrefix = 'agent.external.'

/** The model the thread last answered on that was not only a fallback, else the one its newest run was started with. */
const ranIn = Effect.fnUntraced(function* (threadId: string): Effect.fn.Return<Ran | undefined, unknown, Kernel> {
  const recorded = yield* ModelRecord.chosen(threadId)
  if (recorded !== null) return recorded
  const kernel = yield* Kernel
  const last = Option.getOrUndefined(yield* LastTurn.of(threadId))
  const model = last?.agent?.model ?? null
  if (last === undefined || model === null) return undefined
  const { input } = yield* kernel.invoke(runsGet, { runId: last.runId })
  const provider = last.kind.startsWith(externalPrefix) ? last.kind.slice(externalPrefix.length) : providerOf(model)

  return { model, provider, effort: Option.getOrUndefined(decodeAsked(input))?.reasoningEffort ?? null }
})

/** A fork made before its own first turn runs on what the thread it came from ran on. */
const ranOrInherited = Effect.fnUntraced(function* (threadId: string) {
  const own = yield* ranIn(threadId)
  if (own !== undefined) return own
  const kernel = yield* Kernel
  const { forkedFrom } = yield* kernel.invoke(threadsGet, { thread: threadId })

  return forkedFrom === null || forkedFrom === undefined ? undefined : yield* ranIn(forkedFrom.threadId)
})

/**
 * The route a thread that names no model goes on with (ask a41krges): the model its last turn answered on, else the one
 * that turn was started with. A fallback nobody picked is not followed: the turn starts on the model it stood in for, and
 * may fall back again. Read each time and never saved, so a thread that moves to another model is followed. No
 * account is named: the priorities pick one, as for every route a person did not pin.
 *
 * None when the thread never ran, and when that model may not run here any more: its CLI is off or gone, its provider
 * retired it, the installation does not allow it or every account for it is off. A spent account is not a reason: it
 * comes back, and the turn waits or refuses as it does on a saved route.
 */
const ranRoute = (threadId: string): Effect.Effect<Followed | undefined, never, Kernel> =>
  Effect.gen(function* () {
    const ran = yield* ranOrInherited(threadId)
    if (ran === undefined) return undefined
    const kernel = yield* Kernel
    const runtime = (yield* kernel.invoke(agentsList, {})).find(agent => agent.external === true && agent.id === ran.provider)
    const namespaced = ran.model.startsWith(`${ran.provider}/`)
    if (runtime === undefined ? !namespaced : runtime.enabled === false) return undefined
    // OpenCode names its models `provider/model`: that pair is the route it takes, not a model of its own namespace.
    const route: ThreadModelRoute = {
      model: ran.model.includes('/') ? ran.model : `${ran.provider}/${ran.model}`,
      account: null,
      effort: Option.getOrNull(decodeEffort(ran.effort)),
    }
    if (runtime === undefined && Option.isSome(yield* routeLoss(route))) return undefined
    const asked = namespaced ? ran.model : `${ran.provider}/${ran.model}`
    if ((yield* kernel.invoke(modelsUnserved, { model: asked })) !== null) return undefined

    return runtime === undefined ? { route } : { route, runtime: runtime.id }
  }).pipe(
    Effect.withSpan('thread ran route', { attributes: { threadId } }),
    Effect.catchCause(cause => Effect.as(Effect.logDebug(`thread ${threadId}: the model it last ran on could not be read`, cause), undefined)),
  )

/** Whether `agent` is the default one with no model, preset or CLI of its own: naming it picks nothing. */
const picksNothing = (agent: ResolvedAgent | undefined): boolean =>
  agent !== undefined && agent.isDefault && agent.model === undefined && agent.presetId === undefined && agent.harness === undefined

type Agents = { readonly agents: ReadonlyArray<ResolvedAgent> }
type Overrides = Effect.Success<ReturnType<typeof ThreadSettings.overrides<'agent' | 'model' | 'route'>>>

/** The agent a turn that names none runs as: the thread's own, else the default one. */
const agentOf = (settings: Agents, overrides: Overrides) => {
  const named = Option.getOrUndefined(overrides.agent)
  return settings.agents.find(agent => (named === undefined ? agent.isDefault : agent.id === named))
}

/** Whether nothing the thread keeps names a model: no route, no model, and no agent but a default one that names none. */
const namesNoModel = (settings: Agents, overrides: Overrides): boolean =>
  Option.isNone(overrides.route) && Option.isNone(overrides.model) && picksNothing(agentOf(settings, overrides))

/**
 * The route a thread with none saved runs on by what it names itself: its own model, else its agent's. No account is
 * named: a call that names one is held to it, and the agent's fallbacks would no longer apply.
 */
const namedRoute = (settings: Agents, overrides: Overrides): ThreadModelRoute | undefined => {
  if (Option.isSome(overrides.route)) return undefined
  const agent = agentOf(settings, overrides)
  const model = Option.getOrUndefined(overrides.model) ?? agent?.model

  return model === undefined ? undefined : { model, account: null, effort: agent?.reasoningEffort ?? null }
}

/** What a thread with no saved route runs on: by what it names itself, else by what it ran on before. */
export class RanRoute {
  static readonly of = ranRoute
  static readonly named = namedRoute
  static readonly namesNoModel = namesNoModel
  static readonly picksNothing = picksNothing
}
