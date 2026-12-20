import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { DecisionAdvice } from '@notrecode/runtime-contracts/decision-advice'
import { Effect, Option } from 'effect'

/**
 * The second opinion the queue may ask about an entry its gate refused: did this change cause the failure, or is it
 * unrelated (a known baseline red on the target, a flake the rerun rules did not catch)? `decide` puts that to the
 * `decide.ask` seam by id and records the answer on the refused entry; `off` refuses on the rule alone and spends nothing.
 *
 * The refusal stands either way. The advice tells the person (or agent) reading the refusal where to look first; it never
 * requeues or lands an entry, because a wrong "unrelated" would land a real break.
 */

/** What the judge reads: what failed, where, the line it printed, and what the refused change touched. */
export interface RefusalEvidence {
  readonly checks: ReadonlyArray<string>
  /** How many entries the red gate covered when this one was named the culprit. */
  readonly size: number
  /** The first failing line, or the gate's reason when it printed none. */
  readonly detail: string
  /** The paths the refused change touched against its base; empty when the workspace could not say. */
  readonly paths: ReadonlyArray<string>
}

/** The refusal advice's decisions and its one call: what to ask, when, what to record, and how to ask it. */
export class RefusalAdvice {
  static readonly modes = ['off', 'decide'] as const

  static readonly question =
    'Did the change under test cause this failing check, or is the failure unrelated to it (a baseline already red on the target, or a flake)?'

  static readonly criteria = [
    'A pass means caused: the failure reads, imports, or exercises what the change touched, so the change must be fixed before it lands.',
    'A fail means unrelated: nothing the change touched can reach the failing code (an already-red baseline, the environment, a timing flake), so the same failure would show without it.',
    'When the evidence cannot tell them apart, answer neither.',
  ].join('\n')

  /** A refusal with no named failing check (a crash, a skipped required check) has nothing a judge can attribute. */
  static due(input: { readonly advice: RefusalAdviceMode; readonly failed: ReadonlyArray<string> }) {
    return input.advice === 'decide' && input.failed.length > 0
  }

  static text(advice: RefusalAdviceVerdict) {
    const called = advice.verdict === 'caused' ? 'caused by this change' : 'unrelated to this change (a known baseline or a flake)'
    return `A judge read the failure and called it ${called}: ${advice.reason}`
  }

  static evidence(evidence: RefusalEvidence) {
    const shown = evidence.paths.slice(0, 50)
    return [
      `${evidence.checks.join(', ')} failed in a gate over ${evidence.size === 1 ? '1 entry' : `${evidence.size} entries`}, and this entry was named the culprit.`,
      evidence.detail === '' ? '' : `The failing run printed: ${evidence.detail.slice(0, 500)}`,
      shown.length === 0
        ? 'The paths the change touched are unknown.'
        : `The change touched: ${shown.join(', ')}${evidence.paths.length > shown.length ? ` and ${evidence.paths.length - shown.length} more` : ''}`,
    ]
      .filter(line => line !== '')
      .join('\n')
  }

  /**
   * Puts the refusal to `decide.ask`. A missing judge, a refusal, a timeout, an abstain or an unreadable answer returns
   * `None`: the refusal note stands exactly as the rule wrote it.
   */
  static ask(kernel: KernelShape, evidence: RefusalEvidence): Effect.Effect<Option.Option<RefusalAdviceVerdict>> {
    return DecisionAdvice.ask(kernel, {
      question: RefusalAdvice.question,
      criteria: RefusalAdvice.criteria,
      evidence: RefusalAdvice.evidence(evidence),
    }).pipe(
      Effect.timeoutOption('30 seconds'),
      Effect.map(answer =>
        Option.flatMap(answer, value =>
          Option.map(DecisionAdvice.reasoned(value), (decoded): RefusalAdviceVerdict => ({
            verdict: decoded.verdict === 'pass' ? 'caused' : 'unrelated',
            reason: decoded.reason,
          })),
        ),
      ),
      Effect.catchCause(cause =>
        Effect.logDebug('integration queue: the refusal advice abstained (load a `decide.ask` judge to get one)', cause).pipe(
          Effect.as(Option.none<RefusalAdviceVerdict>()),
        ),
      ),
      Effect.withSpan('integration queue refusal advice', { attributes: { checks: evidence.checks.length } }),
    )
  }
}

export type RefusalAdviceMode = (typeof RefusalAdvice.modes)[number]
interface RefusalAdviceVerdict {
  readonly verdict: 'caused' | 'unrelated'
  readonly reason: string
}
