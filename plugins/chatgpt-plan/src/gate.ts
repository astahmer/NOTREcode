import { CurrentInvocation, type Participant } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { ModelError, providerOf } from '@notrecode/models/contracts'
import { PickedRoute, type RouteTarget } from '@notrecode/models/picker-contracts'
import { resolveSetting } from '@notrecode/runtime-contracts/config-resolve'
import { isGuestSubject } from '@notrecode/runtime-contracts/guests'
import { threadsGet } from '@notrecode/threads/contracts'
import { Effect, Option } from 'effect'
import type { Choices } from './choices.ts'
import { type PlanError, planProvider } from './shared.ts'

/** The route a thread keeps for itself; a default it would start on does not count. */
const threadRoute = (threadId: string) => resolveSetting({ key: 'agent-loop.modelRoute', threadId, schema: PickedRoute, threadOnly: true })

const refusal = (model: string, input: { readonly reason: ModelError['reason']; readonly message: string; readonly hint: string }) =>
  new ModelError({ model, provider: planProvider, ...input })

/** `invalid-request`: a call nobody chose is neither repeated nor moved on to another model. */
const notChosen = (model: string) =>
  refusal(model, {
    reason: 'invalid-request',
    message: `${model} uses a ChatGPT plan, so it runs only in a thread where a person chose it. Nothing was sent.`,
    hint: 'Choose this model once in the model picker of this thread, then send the message again.',
  })

const unknownThread = (model: string) =>
  refusal(model, {
    reason: 'server',
    message: 'Who started this thread could not be read, so nothing was sent to the ChatGPT plan.',
    hint: 'Send the message again, or choose this model once in the model picker of this thread.',
  })

const reasonOf = ({ reason }: PlanError): ModelError['reason'] => {
  switch (reason) {
    case 'unavailable':
      return 'server'
    case 'signed-out':
    case 'no-sign-in':
    case 'not-granted':
    case 'invalid-client':
      return 'missing-account'
    default:
      return 'invalid-request'
  }
}

/** Whether everybody this call is for is a person or a process of this installation: no guest, nobody of another one. */
const ofThisInstallation = (participant: Participant): boolean =>
  !isGuestSubject(participant.id) &&
  participant.installation === undefined &&
  (participant.onBehalfOf === undefined || ofThisInstallation(participant.onBehalfOf))

/** Who may use the plan for one turn, decided before a token is read. */
export class PlanGate {
  static readonly isPlanModel = (model: string): boolean => providerOf(model) === planProvider

  /** A failure of the sign-in as the model call that needed it reports it. */
  static readonly refused = (model: string, error: PlanError): ModelError =>
    refusal(model, { reason: reasonOf(error), message: error.message, hint: error.hint })

  /**
   * A turn runs only in a thread whose own route names this model as a person's pick, and only when this plugin saw that
   * person choose it: for this thread, or for new threads when they started this one. The mark in the settings alone is
   * not enough.
   */
  static readonly turn = Effect.fnUntraced(function* (model: string, choices: Choices) {
    const { participant, scope } = yield* CurrentInvocation
    const thread = scope.thread
    if (thread === undefined || !ofThisInstallation(participant)) return yield* notChosen(model)
    const route = Option.getOrUndefined(yield* threadRoute(thread))
    if (route?.model !== model || route.pickedBy !== 'person') return yield* notChosen(model)
    const target: RouteTarget = { _tag: 'Thread', thread }
    const read = (of: RouteTarget) =>
      choices.read(of).pipe(
        Effect.map(chosen => Option.filter(chosen, choice => choice.model === model)),
        Effect.mapError(error => PlanGate.refused(model, error)),
      )
    if (Option.isSome(yield* read(target))) return
    const standing = yield* read({ _tag: 'Installation' })
    if (Option.isNone(standing)) return yield* notChosen(model)
    // A default is for the threads its person starts: one a helper or an automation made never takes it over.
    const { createdBy } = yield* (yield* Kernel).invoke(threadsGet, { thread }).pipe(Effect.mapError(() => unknownThread(model)))
    if (createdBy.kind !== 'human' || createdBy.installation !== null || createdBy.id !== standing.value.by) return yield* notChosen(model)
    // It keeps this choice when the default changes later.
    yield* choices.keep(target, standing.value).pipe(Effect.mapError(error => PlanGate.refused(model, error)))
  })
}
