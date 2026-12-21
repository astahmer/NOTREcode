import { guardsConsult, guardsObserve } from '@notrecode/guards/contracts'
import { ContentHash } from '@notrecode/kernel/hash'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { ConditionProbes } from '@notrecode/plans/condition-probes'
import { checksGet } from '@notrecode/project-checks/contracts'
import { Effect, Option } from 'effect'
import type { Goal } from './contracts.ts'
import { judgeEvidence } from './done-when.ts'
import { GoalRules } from './rules.ts'
import type { JudgeMemo } from './store.ts'

/** What a judge answered beside one condition the probe did not find met: a guard (journaled on it too) or red checks. */
export interface SecondOpinion {
  /** The condition in a person's words: `guard <id> r<n>` or `checks <ids>`. */
  readonly subject: string
  readonly status: 'unmet' | 'unknown'
  /** The guard's residual or unresolved reads, or the red checks' own output. */
  readonly finding: string
  /** The command that reads the condition the judge doubts. */
  readonly review: string
  readonly verdict: 'pass' | 'fail'
  readonly reason: string
  /** False when the answer is the judge's stored one for the same evidence: it still stands, and is not journaled again. */
  readonly fresh: boolean
}

const question = 'Is this goal actually done, whatever its guard says? Answer pass only if the work meets the objective.'

/** One condition's side of the second opinions: met, failing with the judge's opinion, or failing with none. */
interface ConditionOpinion {
  readonly met: boolean
  readonly opinion: Option.Option<SecondOpinion>
}

const met: ConditionOpinion = { met: true, opinion: Option.none() }
const silent: ConditionOpinion = { met: false, opinion: Option.none() }

/**
 * Plan 32 §7.5: one guard's second opinion, asked only when the guard is not met. The same question at the same
 * evidence is answered from the guard's journal (`guards.consult`), its stored answer then standing unjournaled.
 * A guards or decide plugin that is missing or refuses gives no opinion; the guard's verdict stands either way.
 */
const ofGuard = Effect.fn('goal second opinion')(function* (input: { readonly goal: Goal; readonly guardId: string; readonly model: string | undefined }) {
  const kernel = yield* Kernel
  const evidence = yield* judgeEvidence({ goal: input.goal, receipt: null })
  const questionHash = ContentHash.long(JSON.stringify([question, input.goal.objective, evidence, input.model ?? null]))
  const consulted = yield* Effect.option(kernel.invoke(guardsConsult, { id: input.guardId, questionHash }))
  if (Option.isNone(consulted)) return silent
  const verdict = consulted.value.verdict
  if (verdict.status === 'met') return met
  const finding = (verdict.status === 'unmet' ? verdict.residual : verdict.unresolved).slice(0, 5).join('; ')
  const standing = {
    subject: `guard ${input.guardId} r${verdict.revision}`,
    status: verdict.status,
    finding,
    review: `notre guards review ${input.guardId}`,
  }
  const memo = consulted.value.memo
  if (memo !== null) return { met: false, opinion: Option.some<SecondOpinion>({ ...standing, verdict: memo.verdict, reason: memo.reason, fresh: false }) }
  const judged = yield* ConditionProbes.judge({
    question,
    criteria: `Objective: ${input.goal.objective.slice(0, 2_000)}\n\nGuard ${input.guardId} r${verdict.revision} says ${verdict.status}: ${finding.slice(0, 2_000)}`,
    evidence,
    model: input.model,
    timeout: '90 seconds',
  })
  if (judged._tag !== 'Answered') return silent
  yield* kernel
    .invoke(guardsObserve, {
      id: input.guardId,
      revision: verdict.revision,
      evidenceHash: verdict.evidenceHash,
      questionHash,
      status: verdict.status,
      judge: judged.verdict,
      reason: judged.reason.slice(0, 4_000),
    })
    .pipe(Effect.catch(error => Effect.logWarning(`goal ${input.goal.id}: the second opinion on guard ${input.guardId} was not journaled`, error)))
  const opinion: SecondOpinion = { ...standing, verdict: judged.verdict, reason: judged.reason, fresh: true }

  return { met: false, opinion: Option.some(opinion) }
})

const checksQuestion =
  'Is this goal actually done, whatever its red checks say? Answer pass only if the work meets the objective and the failures are not real.'

/**
 * S2: red checks' second opinion, the failing checks' own output as the evidence. The goal keeps the last answer
 * (`memo`), so the same red at the same agent message is not asked about twice: the stored answer stands instead.
 */
const ofChecks = Effect.fn('goal checks second opinion')(function* (input: {
  readonly goal: Goal
  readonly memo: JudgeMemo | null
  readonly model: string | undefined
}) {
  const kernel = yield* Kernel
  const receiptId = input.goal.verdict?.receiptId ?? null
  if (receiptId === null) return { ...silent, memo: input.memo }
  const receipt = yield* Effect.option(kernel.invoke(checksGet, { runId: receiptId, threadId: input.goal.threadId }))
  if (Option.isNone(receipt)) return { ...silent, memo: input.memo }
  const red = receipt.value.results.filter(result => result.required && result.status !== 'passed')
  if (red.length === 0) return { ...met, memo: input.memo }
  const finding = red.map(result => `${result.label} ${result.status}: ${result.output.trim().slice(-1_500)}`).join('\n')
  const evidence = `${yield* judgeEvidence({ goal: input.goal, receipt: null })}\n\nRed checks:\n${finding.slice(0, 6_000)}`
  const key = GoalRules.judgeKey({ criteria: checksQuestion, evidence, model: input.model })
  const stored = input.memo !== null && input.memo.key === key ? input.memo : null
  const answer =
    stored !== null
      ? Option.some(stored)
      : yield* Effect.map(
          ConditionProbes.judge({
            question: checksQuestion,
            criteria: `Objective: ${input.goal.objective.slice(0, 2_000)}`,
            evidence,
            model: input.model,
            timeout: '90 seconds',
          }),
          judged => (judged._tag === 'Answered' ? Option.some<JudgeMemo>({ key, verdict: judged.verdict, reason: judged.reason }) : Option.none<JudgeMemo>()),
        )
  if (Option.isNone(answer)) return { ...silent, memo: input.memo }
  const opinion: SecondOpinion = {
    subject: `checks ${red.map(result => result.checkId).join(', ')}`,
    status: 'unmet',
    finding: finding.slice(0, 2_000),
    review: `notre checks get --run-id ${receiptId}`,
    verdict: answer.value.verdict,
    reason: answer.value.reason,
    fresh: stored === null,
  }

  return { met: false, opinion: Option.some(opinion), memo: answer.value }
})

/**
 * The second opinions a self-healing goal gets: one per guard its probe did not find met, one guard at a time, then one
 * on its red checks. `memo` is the goal's last checks opinion, returned updated. `judgedDone` is true when every guard
 * and checks condition either holds or has the judge calling the work done beside it: what lets a goal whose
 * `selfHeal.complete` is on finish on the judge's word.
 */
export const secondOpinions = Effect.fn('goal second opinions')(function* (input: { readonly goal: Goal; readonly memo: JudgeMemo | null }) {
  const selfHeal = input.goal.selfHeal
  if (selfHeal === undefined) return { opinions: [], memo: input.memo, judgedDone: false }
  const conditions = input.goal.doneWhen ?? []
  const guarded = yield* Effect.forEach(
    conditions.flatMap(condition => (condition._tag === 'Guard' ? [condition.guardId] : [])),
    guardId => ofGuard({ goal: input.goal, guardId, model: selfHeal.model }),
  )
  const checked = conditions.some(condition => condition._tag === 'Checks')
    ? [yield* ofChecks({ goal: input.goal, memo: input.memo, model: selfHeal.model })]
    : []
  const answered: ReadonlyArray<ConditionOpinion> = [...guarded, ...checked]
  const opinions = answered.flatMap(each => Option.toArray(each.opinion))
  const judgedDone = opinions.length > 0 && answered.every(each => each.met || Option.exists(each.opinion, opinion => opinion.verdict === 'pass'))

  return { opinions, memo: checked[0]?.memo ?? input.memo, judgedDone }
})

/** The goal's history line for one second opinion: the condition, what it found, the judge's answer and what to do. */
export const opinionLine = (opinion: SecondOpinion) =>
  opinion.verdict === 'pass'
    ? `${opinion.subject} says ${opinion.status} (${opinion.finding}), but the judge calls the work done: ${opinion.reason}. The condition may be wrong: review it with \`${opinion.review}\`.`
    : `${opinion.subject} says ${opinion.status} (${opinion.finding}), and the judge agrees: ${opinion.reason}`
