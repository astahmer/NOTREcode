import { contribute } from '@notrecode/kernel/contribution'
import { callerIsPerson, CurrentInvocation, type Invocation, Participants } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { modelsRouteGet } from '@notrecode/models/picker-contracts'
import { runsGet, runsList } from '@notrecode/runs/contracts'
import { RoutePick } from '@notrecode/runtime-contracts/route-pick'
import { Effect, Option, Schema } from 'effect'
import { agentThreadRoute, type ThreadModelRoute, turnRunKind } from '../contracts.ts'
import { RanRoute } from '../ran-route.ts'
import { StartRoute } from '../start-route.ts'
import { ThreadSettings } from '../thread-settings.ts'
import { TurnInput } from '../turn.ts'
import { activeStates } from './run-common.ts'
import type { ContributionDomain } from './sources.ts'
import { routeMissing } from './turns.ts'

const decodeTurnInput = Schema.decodeUnknownOption(TurnInput)

/** The route the calling agent's own turn runs on: its thread's active turn, read from the journal. */
const runningRoute = (invocation: Invocation) =>
  Effect.gen(function* () {
    const threadId = invocation.scope.thread
    if (threadId === undefined) return undefined
    const kernel = yield* Kernel
    const [run] = yield* kernel.invoke(runsList, { kind: turnRunKind, threadId, states: [...activeStates], limit: 1 })
    if (run === undefined) return undefined
    const turn = Option.getOrUndefined(decodeTurnInput((yield* kernel.invoke(runsGet, { runId: run.runId })).input))
    if (turn === undefined) return undefined
    const route: ThreadModelRoute = turn.route === undefined ? { model: turn.model, account: null, effort: null } : RoutePick.unmarked(turn.route)

    return route
  }).pipe(Effect.orElseSucceed(() => undefined))

/**
 * Council 2026-12-15: automation runs on its thread's route alone, so creating it on a thread with none fills that route
 * from its creator, once, or refuses: a goal that would pause at round 1 is never created.
 */
export const threadRouteDomain: ContributionDomain = {
  file: 'thread-route.ts',
  order: 20,
  build: sources =>
    Effect.succeed([
      contribute(agentThreadRoute).impl({
        name: 'native',
        strength: 'default',
        run: Effect.fn('agent thread route')(function* (input) {
          const kernel = yield* Kernel
          // Best effort, as a turn keeps its route: a process without the config plugin cannot save a thread setting.
          const keep = (route: ThreadModelRoute) =>
            Participants.asPartOf('agent-loop')(
              kernel.invokeEncoded('config.set', { key: 'agent-loop.modelRoute', value: route, scope: 'thread', thread: input.threadId }),
            ).pipe(Effect.catchCause(cause => Effect.logWarning(`thread ${input.threadId} did not keep its automation route`, cause)))
          const overrides = yield* ThreadSettings.overrides(input.threadId)
          const saved = Option.getOrUndefined(overrides.route)
          if (input.route !== undefined) {
            const route = RoutePick.stated({ route: input.route, kept: saved, person: yield* callerIsPerson })
            yield* keep(route)
            return { source: 'call' as const, route }
          }
          if (saved !== undefined) return { source: 'thread' as const, route: saved }
          if (Option.isSome(overrides.model)) return { source: 'thread' as const, route: { model: overrides.model.value, account: null, effort: null } }
          // A thread that runs an agent of its own, or a default agent that names its own model, preset or harness, runs
          // on that agent: there is nothing to fill.
          const ownDefault = sources.settings.agents.find(agent => agent.isDefault)
          const defaultOwnsOne =
            ownDefault !== undefined && (ownDefault.model !== undefined || ownDefault.presetId !== undefined || ownDefault.harness !== undefined)
          if (Option.isSome(overrides.agent) || defaultOwnsOne) return { source: 'thread' as const, route: null }
          const invocation = yield* CurrentInvocation
          const person = Participants.actsAsPerson(invocation.participant)
          const creator = person
            ? yield* StartRoute.of(sources.settings, input.threadId)
            : invocation.participant.kind === 'agent'
              ? yield* runningRoute(invocation)
              : undefined
          if (creator === undefined) return yield* routeMissing(input.threadId, person)
          yield* keep(creator)

          return { source: person ? ('person' as const) : ('agent' as const), route: creator }
        }),
      }),
      // The one answer the page and the picker read for a thread: what its next turn runs on, by the rule `agent.run` keeps.
      whenLoaded(
        contribute(modelsRouteGet).around({
          name: 'last-answered',
          wrap: next => input =>
            Effect.gen(function* () {
              if (input.target._tag !== 'Thread') return yield* next(input)
              const { thread } = input.target
              const overrides = yield* ThreadSettings.overrides(thread)
              const named = RanRoute.named(sources.settings, overrides)
              if (named !== undefined) return named
              const last = RanRoute.namesNoModel(sources.settings, overrides) ? yield* RanRoute.of(thread) : undefined

              if (last !== undefined) return last.route
              const route = yield* next(input)

              // A page sends the route it reads here back with the first message, so a default is read as the turn would take it.
              return route === null || Option.isSome(overrides.route) ? route : yield* StartRoute.takenBy(thread, route)
            }),
        }),
      ),
    ]),
}
