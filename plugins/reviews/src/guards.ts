import { Verdict } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { callerDecides } from '@notrecode/runtime-contracts/person-only'
import { Effect } from 'effect'

const only = (what: string) =>
  Effect.map(Effect.all([Effect.service(CurrentInvocation), callerDecides]), ([{ participant }, decides]) =>
    decides
      ? Verdict.allow
      : Verdict.deny(
          `${participant.kind} ${participant.id} cannot ${what}; ask a person to do it, with a question (notre review, or the review card in the thread)`,
        ),
  )

/** The admit guard of decisions only a person makes: review decisions and approval envelopes. */
export class Humans {
  static readonly only = only
}
