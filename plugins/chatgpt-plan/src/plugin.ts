import { agentRun, AgentLoopFailure, type ThreadModelRoute } from '@notrecode/agent-loop/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { callerRootedAtOwner, CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel, KernelHandle } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { planExposures } from './exposures.ts'
import { type Account, ModelError, modelsAccount, modelsList } from '@notrecode/models/contracts'
import { modelsPayers } from '@notrecode/models/routes-contracts'
import { ModelSettingFailed, modelsRouteGet, modelsRouteSet, type PickedRoute } from '@notrecode/models/picker-contracts'
import { callerDecides } from '@notrecode/runtime-contracts/person-only'
import { Secrets } from '@notrecode/runtime-contracts/secrets'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { Effect, Layer, Option, Redacted } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { makeAttempts } from './attempts.ts'
import { makeChoices } from './choices.ts'
import { operations, planCancelSignIn, planCompleteSignIn, planSignIn, planSignOut, planStatus, type PlanStatus } from './contracts.ts'
import { PlanGate } from './gate.ts'
import { PlanOAuth } from './oauth.ts'
import { makePlanProvider } from './provider.ts'
import { type KeptSession, openAiEndpoints, PlanError, type PlanEndpoints, planLimitLink, planProvider } from './shared.ts'
import { makePlanTokens } from './tokens.ts'
import { planStateOf } from './state.ts'
import { planComposerLine, planSettingsSection } from './ui-metadata.ts'
import { secretVault } from './vault.ts'

/** The one account of this provider. Its key reference resolves to nothing: the bearer comes from the sign-in, per call. */
const planAccount: Account = { id: planProvider, provider: planProvider, apiKey: 'secret:CHATGPT_PLAN_SIGN_IN' }

const notGranted = () =>
  new PlanError({
    reason: 'not-granted',
    message: 'ChatGPT is signed in, but this app may not use the plan.',
    hint: 'Sign in again and allow the use of the plan, or use another model.',
  })

const signedOut = () =>
  new PlanError({
    reason: 'signed-out',
    message: 'No ChatGPT plan is signed in here.',
    hint: 'Sign in under ChatGPT plan in the settings, or use another model.',
  })

const stateOf = (kept: KeptSession | null): PlanStatus['state'] => {
  if (kept === null || !kept.signedIn) return 'signed-out'

  return kept.granted ? 'signed-in' : 'not-granted'
}

/** What a person picked, on the plan's one account: a route with no account never says who picked it. */
const onPlanAccount = <Route extends PickedRoute | ThreadModelRoute>(route: Route): Route => ({ ...route, account: planProvider, pickedBy: 'person' })

/**
 * "ChatGPT plan": OpenAI's own sign-in for other apps, and the plan's models for the built-in agent. `endpoints` is a
 * test's loopback server, never a setting.
 */
export const chatgptPlanPlugin = (options: { readonly endpoints?: PlanEndpoints } = {}) =>
  definePlugin({
    id: 'chatgpt-plan',
    version: '1.0.0',
    operations,
    setup: Effect.gen(function* () {
      const endpoints = options.endpoints ?? openAiEndpoints
      const handle = yield* KernelHandle
      const http = yield* Layer.build(FetchHttpClient.layer)
      const vault = yield* Layer.build(secretVault(handle.current))
      const state = planStateOf(yield* Secrets, endpoints.auth)
      const tokens = yield* makePlanTokens(endpoints, { state }).pipe(Effect.provideContext(vault), Effect.provideContext(http))
      const attempts = yield* makeAttempts({ endpoints, tokens, state }).pipe(Effect.provideContext(http))
      const choices = yield* makeChoices()

      /** Fails with why the plan cannot pay now; the token itself is not renewed for the question. */
      const usable = Effect.gen(function* () {
        if (!PlanOAuth.usableHere(endpoints))
          return yield* new PlanError({
            reason: 'unsupported-host',
            message: 'The ChatGPT plan cannot be used from this host.',
            hint: 'Use it from NOTREcode on your own computer or server, or use another model.',
          })
        const session = yield* tokens.session
        if (session === null || !session.signedIn) return yield* signedOut()
        if (!session.granted) return yield* notGranted()
      })

      const provider = makePlanProvider({
        endpoints,
        credential: ({ model, purpose }) =>
          Effect.gen(function* () {
            if (purpose === 'turn') {
              const kernel = yield* handle.current.pipe(
                Effect.mapError(
                  error => new ModelError({ model, provider: planProvider, reason: 'server', message: error.message, hint: 'Try again in a moment.' }),
                ),
              )
              yield* PlanGate.turn(model, choices).pipe(Effect.provideService(Kernel, kernel))
            }

            return yield* Effect.andThen(usable, tokens.bearer).pipe(Effect.mapError(error => PlanGate.refused(model, error)))
          }),
      })
      const provided = yield* provider.setup.pipe(Effect.provideContext(http))

      const status = Effect.gen(function* () {
        const session = yield* Effect.result(tokens.session)
        const failure = session._tag === 'Failure' ? session.failure : null
        const kept = session._tag === 'Success' ? session.success : null
        const state = (yield* attempts.waiting) ? 'waiting' : failure !== null && failure.reason !== 'signed-out' ? 'unknown' : stateOf(kept)
        const last = (yield* attempts.problem) ?? failure
        // A person with their own access here is no owner: the address is the owner's alone.
        const forOwner = (yield* callerDecides) && (yield* callerRootedAtOwner)

        return {
          state,
          email: forOwner ? (kept?.email ?? null) : null,
          problem: last === null ? null : { message: last.message, hint: last.hint },
          usage: planLimitLink,
        }
      })

      return [
        ...provided,
        whenLoaded(exposeTools({ name: 'chatgpt-plan', entries: planExposures })),
        contribute(planStatus).impl({ name: 'status', run: () => status }),
        contribute(planSignIn).impl({
          name: 'sign-in',
          run: input =>
            Effect.flatMap(Kernel, kernel =>
              attempts.begin({
                differentAccount: input.differentAccount === true,
                // The plan's own list is what the picker shows, so it is read once as soon as it can be.
                kept: kernel.invoke(modelsList, { provider: planProvider, read: true }).pipe(Effect.ignore),
              }),
            ),
        }),
        contribute(planCompleteSignIn).impl({
          name: 'complete-sign-in',
          run: input => Effect.andThen(attempts.complete(Redacted.value(input.address)), status),
        }),
        contribute(planCancelSignIn).impl({ name: 'cancel-sign-in', run: () => Effect.andThen(attempts.cancel, status) }),
        contribute(planSignOut).impl({
          name: 'sign-out',
          run: () => Effect.flatMap(attempts.signOut, outcome => Effect.map(status, now => ({ outcome, status: now }))),
        }),

        contribute(modelsAccount).impl({
          name: 'chatgpt-plan',
          match: { keys: [planProvider] },
          run: input =>
            input.account !== undefined && input.account !== planProvider
              ? new ModelError({
                  model: input.model,
                  provider: planProvider,
                  reason: 'missing-account',
                  message: `${input.model} runs on the signed-in ChatGPT plan alone, not on the account ${input.account}.`,
                  hint: 'Choose the model again in the model picker.',
                })
              : usable.pipe(
                  Effect.as(planAccount),
                  Effect.mapError(error => PlanGate.refused(input.model, error)),
                ),
        }),
        contribute(modelsPayers).impl({
          name: 'chatgpt-plan',
          match: { keys: [planProvider] },
          run: () =>
            usable.pipe(
              Effect.match({
                onFailure: error => [
                  { id: planProvider, usable: false, reason: error.reason === 'signed-out' ? 'signed out' : error.message, until: null, left: null },
                ],
                onSuccess: () => [{ id: planProvider, usable: true, reason: null, until: null, left: null }],
              }),
            ),
        }),
        // Last, over the provider's own rows: a plan nobody is signed in to offers no model.
        contribute(modelsList).finalize({
          name: 'chatgpt-plan-signed-in',
          band: 'outermost',
          map: models =>
            !models.some(model => model.provider === planProvider)
              ? Effect.succeed(models)
              : Effect.map(Effect.option(usable), signedIn =>
                  models.flatMap(model => (model.provider !== planProvider ? [model] : Option.isSome(signedIn) ? [{ ...model, available: true }] : [])),
                ),
        }),

        // A person's own save is what this plugin keeps as their choice; anybody else's takes an earlier one back.
        contribute(modelsRouteSet).around({
          name: 'chatgpt-plan-choice',
          wrap: next => input =>
            Effect.gen(function* () {
              if ('effort' in input) return yield* next(input)
              const { target, route } = input
              const kernel = yield* Kernel
              const unsaved = (error: PlanError) => new ModelSettingFailed({ setting: 'agent-loop.modelRoute', message: error.message, hint: error.hint })
              if (route === null || !PlanGate.isPlanModel(route.model) || !(yield* callerDecides)) {
                const answer = yield* next(input)
                yield* choices.drop(target).pipe(Effect.mapError(unsaved))
                return answer
              }
              // Another effort for the model a thread shows is saved as a whole route, and chooses no model.
              const shown = target._tag === 'Thread' ? yield* kernel.invoke(modelsRouteGet, { target }) : null
              const answer = yield* next({ target, route: onPlanAccount(route) })
              if (shown?.model === route.model && shown.effort !== route.effort) return answer
              const { participant } = yield* CurrentInvocation
              yield* choices.keep(target, { model: route.model, by: participant.id }).pipe(Effect.mapError(unsaved))

              return answer
            }),
        }),
        // A new thread's pick travels with its first message; a model its composer only opened on chooses nothing.
        whenLoaded(
          contribute(agentRun).around({
            name: 'chatgpt-plan-choice',
            wrap: next => input =>
              Effect.gen(function* () {
                const { route, threadId } = input
                if (input.modelPicked !== true || route === undefined || !PlanGate.isPlanModel(route.model) || !(yield* callerDecides))
                  return yield* next(input)
                const picked = onPlanAccount(route)
                const { participant } = yield* CurrentInvocation
                yield* (yield* Kernel).invoke(modelsRouteSet, { target: { _tag: 'Thread', thread: threadId }, route: picked }).pipe(
                  Effect.andThen(choices.keep({ _tag: 'Thread', thread: threadId }, { model: route.model, by: participant.id })),
                  Effect.mapError(
                    error =>
                      new AgentLoopFailure({
                        message: `The choice of ${route.model} could not be kept, so no turn was started.`,
                        hint:
                          'hint' in error && typeof error.hint === 'string'
                            ? error.hint
                            : 'Choose the model again in the model picker, then send the message again.',
                      }),
                  ),
                )

                return yield* next({ ...input, route: picked })
              }),
          }),
        ),
        contributeUi({ plugin: 'chatgpt-plan', entries: [planSettingsSection, planComposerLine] }),
      ]
    }),
  })
