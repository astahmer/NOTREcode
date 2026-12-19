import { decideAsk } from '@notrecode/decide/contracts'
import { guardsEval } from '@notrecode/guards/contracts'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { type CheckResult, checksDone, checksRun } from '@notrecode/project-checks/contracts'
import { messagesList } from '@notrecode/threads/contracts'
import { Clock, Effect, Option } from 'effect'
import type { DoneCondition, Goal, GoalVerdict } from './contracts.ts'
import { GoalRules } from './rules.ts'
import type { JudgeMemo } from './store.ts'

/**
 * The probe of a goal's "done when": the conditions evaluated by the engine, never by the working agent. Checks and
 * guards first, because they are exact and spend no model call: a fresh passing receipt on the current revision is
 * reused without running anything, and a check that timed out or errored is rerun before it counts as a failure. A judge
 * is asked only once every check and guard passed, with evidence the engine builds, and its answer is memoized by the
 * question. Anything that cannot be evaluated is `unknown`, which never completes a goal.
 */

type Outcome = { readonly status: GoalVerdict['status']; readonly residual: string; readonly receiptId: string | null; readonly flaky: ReadonlyArray<string> }

const unknown = (residual: string): Outcome => ({ status: 'unknown', residual, receiptId: null, flaky: [] })

const available = (kernel: KernelShape, id: string) => Effect.map(Effect.option(kernel.operation(id)), Option.isSome)

const describe = (error: unknown) =>
  typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string' ? error.message : String(error)

const redOf = (results: ReadonlyArray<CheckResult>) => results.filter(result => result.required && result.status !== 'passed')

const residualOf = (results: ReadonlyArray<CheckResult>) =>
  redOf(results)
    .map(result => `check ${result.checkId} ${result.status}${result.output.trim() === '' ? '' : `: ${result.output.trim().slice(-400)}`}`)
    .join('\n')

/** Whether a receipt already proves these checks: every named one passed (or, naming none, the whole receipt did). */
const covers = (run: { readonly status: string; readonly results: ReadonlyArray<CheckResult> }, checks: ReadonlyArray<string> | undefined) =>
  checks === undefined ? run.status === 'passed' : checks.every(id => run.results.some(result => result.checkId === id && result.status === 'passed'))

const checksOutcome = (input: {
  readonly threadId: string
  readonly checks: ReadonlyArray<string> | undefined
  readonly retries: number
  readonly retryFailed: boolean
}) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    if (!(yield* available(kernel, checksRun.id)))
      return unknown('no project checks are loaded, so the Checks condition cannot run (enable project-checks and declare checks)')
    const fresh = yield* kernel.invoke(checksDone, { threadId: input.threadId }).pipe(Effect.option)
    if (Option.isSome(fresh) && fresh.value.done && fresh.value.freshness === 'current' && fresh.value.run !== null && covers(fresh.value.run, input.checks))
      return {
        status: 'met',
        residual: `receipt ${fresh.value.run.id} passed on the current revision`,
        receiptId: fresh.value.run.id,
        flaky: [],
      } satisfies Outcome

    const scope = input.checks === undefined ? {} : { checks: [...input.checks] }
    let ran = yield* kernel.invoke(checksRun, { threadId: input.threadId, ...scope })
    let results: ReadonlyArray<CheckResult> = ran.results
    const flaky: Array<string> = []
    for (let attempt = 0; attempt < input.retries; attempt++) {
      const retry = GoalRules.checksToRetry({ results, retryFailed: input.retryFailed })
      if (retry.length === 0) break
      ran = yield* kernel.invoke(checksRun, { threadId: input.threadId, checks: [...retry] })
      const rerun = new Map(ran.results.map(result => [result.checkId, result]))
      flaky.push(...retry.filter(id => rerun.get(id)?.status === 'passed'))
      results = results.map(result => rerun.get(result.checkId) ?? result)
    }

    return redOf(results).length === 0
      ? ({ status: 'met', residual: ran.summary, receiptId: ran.id, flaky } satisfies Outcome)
      : ({ status: 'unmet', residual: residualOf(results), receiptId: ran.id, flaky } satisfies Outcome)
  }).pipe(Effect.catch(error => Effect.succeed(unknown(`the checks could not run: ${describe(error)}`))))

/** A stored guard, evaluated by `guards.eval` with no model: what it saw unmet is the residual, what it could not read keeps it unknown. */
const guardOutcome = (guardId: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    if (!(yield* available(kernel, guardsEval.id))) return unknown('the guards plugin is not loaded, so the Guard condition cannot be evaluated')
    const verdict = yield* kernel.invoke(guardsEval, { id: guardId })
    const lines = verdict.status === 'unmet' ? verdict.residual : verdict.unresolved

    return { status: verdict.status, residual: [`guard ${guardId}`, ...lines].join('\n'), receiptId: null, flaky: [] } satisfies Outcome
  }).pipe(Effect.catch(error => Effect.succeed(unknown(`guard ${guardId} could not be evaluated: ${describe(error)}`))))

/** What the judge reads: the objective, the checks' receipt and the agent's latest words, built here and bounded. */
const judgeEvidence = Effect.fn('goal judge evidence')(function* (input: { readonly goal: Goal; readonly receipt: string | null }) {
  const kernel = yield* Kernel
  const page = yield* kernel
    .invoke(messagesList, { thread: input.goal.threadId, order: 'desc', limit: 20 })
    .pipe(Effect.orElseSucceed(() => ({ messages: [], next: null })))
  const said = page.messages
    .find(message => message.author.kind === 'agent')
    ?.parts.flatMap(part => (part._tag === 'Text' ? [part.text.trim()] : []))
    .join('\n')

  return [
    `Objective: ${input.goal.objective.slice(0, 2_000)}`,
    input.receipt === null ? '' : `Checks: ${input.receipt.slice(0, 2_000)}`,
    said === undefined || said === '' ? '' : `The agent's latest message:\n${said.slice(-8_000)}`,
  ]
    .filter(line => line !== '')
    .join('\n\n')
})

const judgeOutcome = Effect.fn('goal judge')(function* (input: {
  readonly goal: Goal
  readonly condition: Extract<DoneCondition, { _tag: 'Judge' }>
  readonly receipt: string | null
  readonly memo: JudgeMemo | null
}) {
  const kernel = yield* Kernel
  const evidence = yield* judgeEvidence(input)
  const key = GoalRules.judgeKey({ criteria: input.condition.criteria, evidence, model: input.condition.model })
  const fromMemo = input.memo !== null && input.memo.key === key
  const answer: Option.Option<JudgeMemo> = fromMemo
    ? Option.fromNullishOr(input.memo)
    : (yield* available(kernel, decideAsk.id))
      ? yield* kernel
          .invoke(decideAsk, {
            question: 'Is this goal done?',
            criteria: input.condition.criteria,
            evidence,
            ...(input.condition.model === undefined ? {} : { model: input.condition.model }),
          })
          .pipe(
            Effect.timeoutOption('90 seconds'),
            Effect.map(Option.map(outcome => ({ key, verdict: outcome.verdict, reason: outcome.reason }))),
            Effect.orElseSucceed(() => Option.none<JudgeMemo>()),
          )
      : Option.none()

  if (Option.isNone(answer))
    return { outcome: unknown('the judge could not answer (no decide plugin, a refusal or a timeout)'), memo: input.memo, asked: !fromMemo }
  const outcome: Outcome = {
    status: answer.value.verdict === 'pass' ? 'met' : 'unmet',
    residual: `judge: ${answer.value.reason}`,
    receiptId: null,
    flaky: [],
  }

  return { outcome, memo: answer.value, asked: !fromMemo }
})

/** One probe of every condition of `goal.doneWhen`; the memo comes back updated, and `asked` says whether a judge spent a call. */
export const probeDoneWhen = (input: { readonly goal: Goal; readonly memo: JudgeMemo | null; readonly retries: number; readonly retryFailed: boolean }) =>
  Effect.gen(function* () {
    const conditions = input.goal.doneWhen ?? []
    const checks: Array<Outcome> = []
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- check suites share one workspace, so they run one at a time
    for (const condition of conditions)
      if (condition._tag === 'Checks')
        checks.push(yield* checksOutcome({ threadId: input.goal.threadId, checks: condition.checks, retries: input.retries, retryFailed: input.retryFailed }))
    const guards = yield* Effect.forEach(
      conditions.flatMap(condition => (condition._tag === 'Guard' ? [condition.guardId] : [])),
      guardOutcome,
      { concurrency: 4 },
    )
    const outcomes: Array<Outcome> = [...checks, ...guards]
    let memo = input.memo
    let asked = false
    if (outcomes.every(outcome => outcome.status === 'met')) {
      const receipt = checks.map(outcome => outcome.residual).join('\n')
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each judge reads the memo the previous one wrote
      for (const condition of conditions)
        if (condition._tag === 'Judge') {
          const judged = yield* judgeOutcome({ goal: input.goal, condition, receipt: receipt === '' ? null : receipt, memo })
          outcomes.push(judged.outcome)
          memo = judged.memo
          asked = asked || judged.asked
        }
    }
    const combined = GoalRules.combineProbe(outcomes)
    const verdict: GoalVerdict = {
      status: combined.status,
      residual: combined.residual,
      receiptId: checks.findLast(outcome => outcome.receiptId !== null)?.receiptId ?? null,
      flaky: checks.flatMap(outcome => outcome.flaky),
      at: yield* Clock.currentTimeMillis,
    }

    return { verdict, memo, asked }
  }).pipe(Effect.withSpan('goal probe', { attributes: { goalId: input.goal.id } }))
