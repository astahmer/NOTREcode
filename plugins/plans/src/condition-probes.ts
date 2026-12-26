import { decideAsk } from '@notrecode/decide/contracts'
import { guardsEval } from '@notrecode/guards/contracts'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { type CheckResult, checksDone, checksRun } from '@notrecode/project-checks/contracts'
import { type Duration, Effect, Option, Schema } from 'effect'

/**
 * The mechanical "done" questions a plan step and a goal both ask, answered once: run the declared checks (a fresh
 * receipt on the current revision answers without running anything, a transient failure is rerun before it counts),
 * evaluate a stored guard with no model, and ask the judge. Each answer says what it saw; what it means is the caller's:
 * a goal reads `Unavailable` as `unknown`, a plan parks the step on it.
 */

/** What a refusal or a defect carries that is worth a reader's line: its tag and its own message, when it has them. */
const FailureFields = Schema.Struct({
  _tag: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  /** A refusal says why here: it carries no message of its own. */
  reason: Schema.optionalKey(Schema.String),
  hint: Schema.optionalKey(Schema.String),
})
const decodeFailure = Schema.decodeUnknownOption(FailureFields)

/** A refusal or a defect as one line a person can read: the tag, then whatever it says. */
const describe = (error: unknown): string => {
  const fields = decodeFailure(error)
  if (Option.isNone(fields)) return String(error)
  const tag = fields.value._tag ?? 'Error'

  // An error class always has a `message`, empty when it was given none.
  const said = fields.value.message || fields.value.reason

  return said === undefined || said === '' ? tag : `${tag}: ${said}`
}

const hintOf = (error: unknown): string | null => Option.getOrNull(Option.flatMap(decodeFailure(error), fields => Option.fromNullishOr(fields.hint)))

/** The operations a condition needs, present only when the plugin that serves them is loaded. */
const available = (kernel: KernelShape, id: string) => Effect.map(Effect.option(kernel.operation(id)), Option.isSome)

/** Check statuses a rerun may clear: the run itself broke, not the code it checked. `failed` only when the caller opts in. */
const transientStatuses: ReadonlyArray<string> = ['timed-out', 'error']

/** The red required checks worth one more run: every one timed out or errored (or failed, with `retryFailed`), else none. */
const checksToRetry = (input: {
  readonly results: ReadonlyArray<{ readonly checkId: string; readonly status: string; readonly required: boolean }>
  readonly retryFailed: boolean
}): ReadonlyArray<string> => {
  const red = input.results.filter(result => result.required && result.status !== 'passed')
  const retryable = (status: string) => transientStatuses.includes(status) || (input.retryFailed && status === 'failed')

  return red.every(result => retryable(result.status)) ? red.map(result => result.checkId) : []
}

/** Red checks that block: required ones, plus any the condition named, since naming a check asks for it whatever its default. */
const redOf = (input: { readonly results: ReadonlyArray<CheckResult>; readonly named: ReadonlyArray<string> | undefined }) =>
  input.results.filter(result => (result.required || (input.named?.includes(result.checkId) ?? false)) && result.status !== 'passed')

const residualOf = (input: { readonly results: ReadonlyArray<CheckResult>; readonly named: ReadonlyArray<string> | undefined }) =>
  redOf(input)
    .map(result => `check ${result.checkId} ${result.status}${result.output.trim() === '' ? '' : `: ${result.output.trim().slice(-400)}`}`)
    .join('\n')

/** Whether a receipt already proves these checks: every named one passed (or, naming none, the whole receipt did). */
const covers = (run: { readonly status: string; readonly results: ReadonlyArray<CheckResult> }, checks: ReadonlyArray<string> | undefined) =>
  checks === undefined ? run.status === 'passed' : checks.every(id => run.results.some(result => result.checkId === id && result.status === 'passed'))

type ChecksProbe =
  | { readonly _tag: 'Unavailable'; readonly reason: string; readonly hint: string | null }
  | { readonly _tag: 'Passed'; readonly reason: string; readonly receiptId: string; readonly flaky: ReadonlyArray<string> }
  | { readonly _tag: 'Failed'; readonly reason: string; readonly receiptId: string; readonly flaky: ReadonlyArray<string> }

/** `done means checks passed`: a fresh covering receipt, else a run (retried `retries` times on transient reds), confirmed by `checks.done`. */
const checks = (input: {
  readonly threadId: string
  readonly checks: ReadonlyArray<string> | undefined
  readonly retries: number
  readonly retryFailed: boolean
}): Effect.Effect<ChecksProbe, never, Kernel> =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    if (!(yield* available(kernel, checksRun.id)))
      return { _tag: 'Unavailable', reason: 'no project checks are loaded, so a Checks condition has nothing to run', hint: null } satisfies ChecksProbe
    const fresh = yield* kernel.invoke(checksDone, { threadId: input.threadId }).pipe(Effect.option)
    if (Option.isSome(fresh) && fresh.value.done && fresh.value.freshness === 'current' && fresh.value.run !== null && covers(fresh.value.run, input.checks))
      return {
        _tag: 'Passed',
        reason: `receipt ${fresh.value.run.id} passed on the current revision`,
        receiptId: fresh.value.run.id,
        flaky: [],
      } satisfies ChecksProbe

    const scope = input.checks === undefined ? {} : { checks: [...input.checks] }
    let ran = yield* kernel.invoke(checksRun, { threadId: input.threadId, ...scope })
    let results: ReadonlyArray<CheckResult> = ran.results
    const flaky: Array<string> = []
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each retry reruns only what the previous run left red
    for (let attempt = 0; attempt < input.retries; attempt++) {
      const retry = checksToRetry({ results, retryFailed: input.retryFailed })
      if (retry.length === 0) break
      ran = yield* kernel.invoke(checksRun, { threadId: input.threadId, checks: [...retry] })
      const rerun = new Map(ran.results.map(result => [result.checkId, result]))
      flaky.push(...retry.filter(id => rerun.get(id)?.status === 'passed'))
      results = results.map(result => rerun.get(result.checkId) ?? result)
    }
    const red = { results, named: input.checks }
    if (redOf(red).length > 0) return { _tag: 'Failed', reason: residualOf(red), receiptId: ran.id, flaky } satisfies ChecksProbe
    const done = yield* kernel.invoke(checksDone, { threadId: input.threadId })
    // The receipt proves the checks passed; `checks.done` adds the one thing a receipt cannot: nothing moved since. A
    // scoped condition asks only that, since `done` also wants the declared checks the scope left out.
    if (input.checks !== undefined)
      return done.freshness === 'stale'
        ? ({ _tag: 'Failed', reason: `${ran.summary}, but the workspace changed since`, receiptId: ran.id, flaky } satisfies ChecksProbe)
        : ({ _tag: 'Passed', reason: ran.summary, receiptId: ran.id, flaky } satisfies ChecksProbe)

    return done.done
      ? ({ _tag: 'Passed', reason: ran.summary, receiptId: ran.id, flaky } satisfies ChecksProbe)
      : ({ _tag: 'Failed', reason: `${ran.summary}, but ${done.reason}`, receiptId: ran.id, flaky } satisfies ChecksProbe)
  }).pipe(
    Effect.catch(error => Effect.succeed<ChecksProbe>({ _tag: 'Unavailable', reason: `the checks could not run: ${describe(error)}`, hint: hintOf(error) })),
  )

type GuardProbe =
  | { readonly _tag: 'Unavailable'; readonly reason: string }
  | {
      readonly _tag: 'Evaluated'
      readonly status: 'met' | 'unmet' | 'unknown'
      /** `guard <id> r<revision>`. */
      readonly named: string
      /** What it saw unmet, or what it could not read. */
      readonly lines: ReadonlyArray<string>
    }

/** A stored guard, evaluated by `guards.eval` with no model. */
const guard = (guardId: string): Effect.Effect<GuardProbe, never, Kernel> =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    if (!(yield* available(kernel, guardsEval.id)))
      return { _tag: 'Unavailable', reason: 'the guards plugin is not loaded, so a Guard condition cannot be evaluated' } satisfies GuardProbe
    const verdict = yield* kernel.invoke(guardsEval, { id: guardId })

    return {
      _tag: 'Evaluated',
      status: verdict.status,
      named: `guard ${verdict.guardId} r${verdict.revision}`,
      lines: verdict.status === 'unmet' ? verdict.residual : verdict.unresolved,
    } satisfies GuardProbe
  }).pipe(Effect.catch(error => Effect.succeed<GuardProbe>({ _tag: 'Unavailable', reason: `guard ${guardId} could not be evaluated: ${describe(error)}` })))

type JudgeProbe =
  | { readonly _tag: 'Unavailable'; readonly reason: string }
  | { readonly _tag: 'Answered'; readonly verdict: 'pass' | 'fail'; readonly reason: string }

/** The judge (`decide.ask`) on the evidence the caller built; no answer within `timeout` is unavailable, never a pass. */
const judge = (input: {
  readonly question: string
  readonly criteria: string
  readonly evidence: string
  readonly model: string | undefined
  readonly timeout: Duration.Input | null
}): Effect.Effect<JudgeProbe, never, Kernel> =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    if (!(yield* available(kernel, decideAsk.id)))
      return { _tag: 'Unavailable', reason: 'no decision seam (decide) is loaded, so a Judge condition cannot be judged' } satisfies JudgeProbe
    const question = { question: input.question, criteria: input.criteria, evidence: input.evidence }
    const asked = kernel.invoke(decideAsk, input.model === undefined ? question : { ...question, model: input.model })
    const answer = input.timeout === null ? yield* Effect.map(asked, Option.some) : yield* Effect.timeoutOption(asked, input.timeout)
    if (Option.isNone(answer)) return { _tag: 'Unavailable', reason: 'the judge did not answer in time' } satisfies JudgeProbe

    return { _tag: 'Answered', verdict: answer.value.verdict, reason: answer.value.reason } satisfies JudgeProbe
  }).pipe(Effect.catch(error => Effect.succeed<JudgeProbe>({ _tag: 'Unavailable', reason: `the judge could not answer: ${describe(error)}` })))

/** The condition questions a plan step and a goal share. */
export class ConditionProbes {
  static readonly available = available
  static readonly describe = describe
  static readonly checksToRetry = checksToRetry
  static readonly checks = checks
  static readonly guard = guard
  static readonly judge = judge
}
