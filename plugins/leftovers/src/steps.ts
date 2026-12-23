import { ParticipantSchema } from '@notrecode/kernel/delegation'
import { CallerOwner, CallerSession, CurrentInvocation, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { Codecs } from '@notrecode/kernel/codecs'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Duration, Effect, Option, Schema } from 'effect'
import { LeftoverFailure, type OwnedRecord } from './contracts.ts'

type Step = NonNullable<OwnedRecord['step']>

/** The longest input a step may carry: it is shown whole to the person who confirms it. */
const maxInputLength = 2_000

const defaultTimeout = Duration.minutes(2)

/**
 * What a step may never call: a command line (a declared command must never run on a person's click), the tool that would
 * hide the real one behind its own name, and the cleanup itself.
 */
const refusedOperations: ReadonlySet<string> = new Set(['processes.start', 'processes.restart', 'processes.input'])
const refusedPrefixes = ['shell.', 'terminal.', 'codemode.', 'tools.', 'leftovers.'] as const

const Described = Schema.Struct({ missing: Schema.Array(Schema.String) })
const decodeParticipant = Schema.decodeUnknownOption(ParticipantSchema)
const decodeDescribed = Schema.decodeUnknownOption(Described)

const inputOf = (step: Step): Schema.Json => step.input ?? {}

/** The call in one line, exactly as it will be made: what the row's drawer and the CLI show. */
const describe = (step: Step) => `${step.operation} ${JSON.stringify(inputOf(step))}`

/** `scope.kind` reads as `scope`: the tag says which one it is, not a field of its own. */
const namedAt = (at: string, key: string) => {
  if (at === '') return key
  return key === 'kind' || key === '_tag' ? at : `${at}.${key}`
}

const wordsOf = (value: Schema.Json, at: string): ReadonlyArray<string> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0
    ? Object.entries(value).flatMap(([key, each]) => wordsOf(each, namedAt(at, key)))
    : [`${at} ${JSON.stringify(value)}`.trim()]

/** The longest opening of a tool's description that still reads as its name. */
const maxNameLength = 60

/** What the tool says it does, up to its first stop (`Create a space`), or its id when it opens with a long sentence. */
const nameOf = (step: Step, description: string | undefined) => {
  const opening = description?.split(/[.:;,(]\s?/u)[0]?.trim() ?? ''
  return opening === '' || opening.length > maxNameLength ? `calls ${step.operation}` : opening
}

/** The same call for a person to read, every input kept: `Create a space: title "Findings", scope "team"`. The tool's words, never the agent's. */
const inWords = Effect.fn('leftovers step words')(function* (step: Step) {
  const kernel = yield* Kernel
  const found = yield* kernel.operation(step.operation).pipe(Effect.option)
  const name = nameOf(step, Option.getOrUndefined(found)?.description)
  const words = wordsOf(inputOf(step), '').join(', ')

  return words === '{}' ? name : `${name}: ${words}`
})

/** Why this installation would not run the step, or null: asked when it is declared and again before it runs. */
const refusalOf = Effect.fn('leftovers step check')(function* (step: Step) {
  const { operation } = step
  if (refusedOperations.has(operation) || refusedPrefixes.some(prefix => operation.startsWith(prefix)))
    return `${operation} cannot be a clean-up step: a step calls one NOTREcode tool, never a command, a script or the clean-up itself`
  if (JSON.stringify(inputOf(step)).length > maxInputLength) return `its input is longer than ${maxInputLength} characters, too long for a person to check`
  const kernel = yield* Kernel
  const found = yield* kernel.operation(operation).pipe(Effect.option)
  if (Option.isNone(found)) return `no tool is named ${operation} here; tools.search finds the right id`
  const { seam, approval, ownerOnly, kind, input } = found.value
  if (seam === true || kind === 'stream' || kind === 'subscription') return `${operation} is not a tool one call can finish`
  if (approval === true || ownerOnly === true) return `${operation} is a decision only a person makes`
  const described = yield* kernel.invokeEncoded('tools.describe', { operations: [operation] }).pipe(Effect.option)
  const surface = Option.flatMap(described, decodeDescribed)
  if (Option.isNone(surface)) return 'clean-up steps run through tools.call, which this installation does not have: enable the mcp plugin'
  if (surface.value.missing.includes(operation)) return `${operation} is not offered as a tool`
  const decoded = yield* Schema.decodeUnknownEffect(Codecs.json(input))(inputOf(step)).pipe(Effect.result)

  return decoded._tag === 'Failure' ? `its input does not fit ${operation}: ${decoded.failure.message}` : null
})

/** `leftovers.releaseCheck` for a step: what will be called, and why it would not be. */
const check = ({ step }: OwnedRecord) =>
  step === null
    ? Effect.succeed({ blocker: 'This step names no tool to call: nothing will run.', action: 'nothing' })
    : Effect.all({ blocker: refusalOf(step), brief: inWords(step) }).pipe(Effect.map(read => ({ ...read, action: `calls ${describe(step)}` })))

/**
 * Makes the call as the agent that declared it, never as the person who confirmed: the invocation is an automation on
 * that agent's behalf, and the person's owner standing is taken off, so the tool's own guards and approvals decide as they
 * would have for the agent. A caller's grant is kept, because taking it off would widen what a paired device may do.
 */
const run =
  (options: { readonly timeout?: Duration.Input | undefined }) =>
  (record: OwnedRecord): Effect.Effect<{ readonly released: boolean; readonly message: string }, LeftoverFailure, Kernel> =>
    Effect.gen(function* () {
      const { step } = record
      if (step === null) return { released: false, message: 'This step names no tool to call: nothing ran.' }
      const refusal = yield* refusalOf(step)
      if (refusal !== null) return { released: false, message: `Not run: ${refusal}.` }
      const kernel = yield* Kernel
      const { correlationId } = yield* CurrentInvocation
      const confirmedByOwner = yield* CallerOwner
      const session = yield* CallerSession
      const { by, thread } = record.owner
      const declaredBy = decodeParticipant(by)
      if (Option.isNone(declaredBy)) return { released: false, message: 'Not run: its record does not say who declared it, so nobody’s approvals can decide.' }
      const participant: Participant = { id: `cleanup:${record.key}`, kind: 'automation', onBehalfOf: declaredBy.value }
      const timeout = options.timeout ?? defaultTimeout
      const answer = yield* kernel
        .invokeEncoded('tools.call', { operation: step.operation, input: inputOf(step) })
        .pipe(
          withInvocation({ participant, scope: thread === null ? {} : { thread }, correlationId }),
          Effect.provideService(CallerOwner, false),
          Effect.provideService(CallerSession, confirmedByOwner ? undefined : session),
          Effect.timeoutOption(timeout),
          Effect.result,
        )
      if (answer._tag === 'Failure') return { released: false, message: `${step.operation} failed, so the step stays: ${reasonOf(answer.failure)}` }
      if (Option.isNone(answer.success))
        return {
          released: false,
          message: `${step.operation} did not answer within ${Duration.format(Duration.fromInputUnsafe(timeout))}. It may still have worked: check before running it again.`,
        }

      return { released: true, message: `Ran ${step.operation}.` }
    }).pipe(Effect.withSpan('cleanup step run', { attributes: { operation: record.step?.operation ?? 'none' } }))

const decodeFailure = Schema.decodeUnknownOption(
  Schema.Struct({
    _tag: Schema.optionalKey(Schema.String),
    message: Schema.optionalKey(Schema.String),
    reason: Schema.optionalKey(Schema.String),
    error: Schema.optionalKey(Schema.Unknown),
  }),
)

/** The innermost failure's words: `tools.call` wraps the tool's own error, and each boundary it crossed wraps that. */
const wordsIn = (error: unknown): string | undefined => {
  const failure = Option.getOrUndefined(decodeFailure(error))
  if (failure === undefined) return undefined
  const inner = failure.error === undefined ? undefined : wordsIn(failure.error)
  if (inner !== undefined) return inner
  if (failure._tag === 'ApprovalRequired') return `it needs an approval nobody gave${failure.reason === undefined ? '' : ` (${failure.reason})`}`
  return failure._tag === 'OperationFailed' ? undefined : (failure.reason ?? failure.message)
}

/** The tool's own words when the boundary carries them, else the error's. */
const reasonOf = (error: { readonly message: string }) => wordsIn(error) ?? error.message

/** Clean-up steps: one tool call an agent registers with `leftovers.declare`, made when its thread is cleaned up. */
export class CleanupSteps {
  static readonly describe = describe
  static readonly refusalOf = refusalOf
  static readonly check = check
  static readonly run = run
}
