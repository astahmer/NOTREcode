import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { DecisionAdvice } from '@notrecode/runtime-contracts/decision-advice'
import { Effect, Option } from 'effect'

/**
 * Whether a mail is worth a turn. A mail wakes its recipient by default, and an FYI ("the build is green") then costs a
 * whole model turn that only acknowledges it. With `decide`, a mail whose sender left `wake` unset is put to the
 * `decide.ask` seam: a mail that needs an answer or an action wakes, an FYI is posted without a turn and read at the
 * recipient's next one. Never dropped, so a wrong "FYI" costs a delay, not the mail.
 */
export class WakeAdvice {
  static readonly modes = ['off', 'decide'] as const

  static readonly question = 'Does this message need its recipient to answer or act on it now, rather than read it at their next turn?'

  static readonly criteria = [
    'A pass means it needs a turn: it asks a question, requests work or a decision, reports a failure or blocker the recipient owns, or waits on the recipient.',
    'A fail means FYI: a status, a confirmation or a result nobody waits on, which the recipient can read whenever their next turn starts.',
    'When it is unclear, answer pass.',
  ].join('\n')

  /**
   * Only a mail whose sender left `wake` to the plugin, and never an answer: a reply is what its asker waits on, so it
   * always wakes.
   */
  static due(input: { readonly advice: WakeAdviceMode; readonly wake: boolean | undefined; readonly replyTo: string | undefined }) {
    return input.advice === 'decide' && input.wake === undefined && input.replyTo === undefined
  }

  static evidence(input: { readonly from: string; readonly body: string }) {
    return [`From: ${input.from}`, `Message: ${input.body.slice(0, 2_000)}`].join('\n')
  }

  /** Whether to wake: only a readable "FYI" answers false; a missing judge, a fault or an abstain keeps the wake. */
  static wake(kernel: KernelShape, input: { readonly from: string; readonly body: string }): Effect.Effect<boolean> {
    return DecisionAdvice.ask(kernel, {
      question: WakeAdvice.question,
      criteria: WakeAdvice.criteria,
      evidence: WakeAdvice.evidence(input),
    }).pipe(
      Effect.timeoutOption('20 seconds'),
      Effect.map(answer =>
        Option.match(Option.flatMap(answer, DecisionAdvice.verdictOnly), { onNone: () => true, onSome: decoded => decoded.verdict === 'pass' }),
      ),
      Effect.catchCause(cause => Effect.logDebug('agent mail: the wake advice abstained (load a `decide.ask` judge to get one)', cause).pipe(Effect.as(true))),
      Effect.withSpan('agent mail wake advice'),
    )
  }
}

export type WakeAdviceMode = (typeof WakeAdvice.modes)[number]
