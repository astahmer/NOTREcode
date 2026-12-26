import type { KernelShape } from '@notrecode/kernel/kernel-service'
import type { Message } from '@notrecode/threads/contracts'
import { Effect, Option, Schema } from 'effect'

/**
 * A subagent can end its turn without doing its task: it answers with a plan, says the work is left for a follow-up and
 * stops. Its run still settles `completed`, so the coordinator reads a result that is not one and the work is lost.
 *
 * Delegation therefore reads a child's final answer twice, cheapest first: a fixed rule (`classify`) names the explicit
 * forms of a hand-back, and only an answer the rule cannot read is put to the `decide.ask` seam — by operation id, so a
 * kernel without a judge keeps the rule alone and spends nothing. A hand-back resumes the child once, with the task
 * restated; the plugin records that resume, so a child that hands the task back a second time is reported as it stands
 * and never loops.
 *
 * A fixed rule can name a hand-back but never certify finished work, which is why `decide` sends every completed
 * child whose answer the rule does not already name to the judge. It is on by default: that is one model call per
 * child, less than the whole coordinator turn a child that hands its task back costs.
 *
 * `stopped` reads no words at all: it starts a child again only when its turn broke off on a tool call and nothing can
 * wake it. Replayed on 369 finished children (2026-12-26) it restarts 3, all of them real stops, where `decide` had
 * restarted 99 and 2 of the 92 checked were needed. It misses a child that says it goes on and then stops.
 */

/** What the rule reads of one answer: an explicit hand-back, or prose no fixed rule can settle. */
const HandbackKinds = ['handback', 'unclear'] as const
type HandbackKind = (typeof HandbackKinds)[number]

/**
 * The explicit forms a child uses to hand its task back. Nothing here is a guess about intent: each one says in words
 * that the work is not done. An answer such as "left for a follow-up" is deliberately *not* matched — that is the
 * phrasing only a judge can weigh.
 */
const handbackMarkers: ReadonlyArray<RegExp> = [
  /\bhand(?:ed|ing|s)?\s+(?:it\s+|this\s+|that\s+|the\s+(?:task|work|job)\s+)?back\b/i,
  /\b(?:not|isn't|wasn't)\s+(?:done|started|finished|complete)\b/i,
  /\b(?:did|have)\s+not\s+(?:do|done|start|started|finish|finished)\b/i,
  /\b(?:left|leave|leaving)\s+(?:it\s+|this\s+|that\s+|them\s+)?(?:undone|unfinished|for\s+later)\b/i,
]

/** What the seam may answer: `pass` is a finished task, `fail` a hand-back. Anything else is a refusal. */
const Answer = Schema.Struct({ verdict: Schema.Literals(['pass', 'fail']), reason: Schema.String })
const decodeAnswer = Schema.decodeUnknownOption(Answer)

/** One reading of a child's final answer: a hand-back, or a finished task. */
const Verdict = Schema.Struct({ verdict: Schema.Literals(['handback', 'finished']), reason: Schema.String })
type HandbackVerdict = typeof Verdict.Type

/** How delegation treats a child's final answer: `off` reads it as the result, `stopped` and `decide` may resume the child. */
export type HandbackAdviceMode = (typeof HandbackAdvice.modes)[number]

/** What a judge reads: the task the child was given and the answer it ended with. */
interface HandbackEvidence {
  /** The task the coordinator posted into the child thread. */
  readonly task: string
  /** The child's final agent answer, as `delegation.report` reads it. */
  readonly answer: string
}

export class HandbackAdvice {
  /** `off` never resumes a child; `stopped` resumes one that broke off without an answer; `decide` reads the answer. */
  static readonly modes = ['off', 'stopped', 'decide'] as const

  /** The judge's reading of one answer, and the schema of what a caller records. */
  static readonly Verdict = Verdict

  /** The question, fixed so every advice call reads the same rule. */
  static readonly question = 'Did this subagent finish the task it was given and report its result, or did it hand the task back?'

  /** What a pass and a fail mean here: a judge that cannot tell them apart should answer with neither. */
  static readonly criteria = [
    'A pass means the subagent did the work: its answer holds the result the task asked for, so a coordinator can use it as it stands.',
    'A fail means it handed the task back: its answer defers the work, describes what it would do, asks for a follow-up, or asks the coordinator to do it instead.',
  ].join('\n')

  /**
   * The fixed rule: an explicit hand-back is named without spending a token, and every other answer — including one that
   * only says the work is left for a follow-up — is `unclear`, which is what the judge is for.
   */
  static classify(answer: string): HandbackKind {
    if (answer.trim() === '') return 'unclear'
    return handbackMarkers.some(marker => marker.test(answer)) ? 'handback' : 'unclear'
  }

  /**
   * Whether this child's answer is read at all: only when the setting asks, the child finished (a failed or cancelled
   * child has no answer to resume), it answered, and it was never resumed before — one resume per child.
   */
  static due(input: { readonly advice: HandbackAdviceMode; readonly state: string; readonly answer: string | null; readonly resumed: boolean }) {
    return input.advice === 'decide' && input.state === 'completed' && !input.resumed && input.answer !== null && input.answer.trim() !== ''
  }

  /**
   * Whether the agent's turn broke off: the last thing it left, reasoning aside, is a tool call or a tool's result and not
   * words. `messages` are newest first; a message someone else posted after the turn says nothing about it.
   */
  static brokeOff(messages: ReadonlyArray<Pick<Message, 'author' | 'parts'>>): boolean {
    const first = messages.findIndex(message => message.author.kind === 'agent')
    if (first === -1) return false
    for (const message of messages.slice(first)) {
      if (message.author.kind !== 'agent') return false
      const last = message.parts.findLast(part => part._tag === 'ToolCall' || part._tag === 'ToolResult' || (part._tag === 'Text' && part.text.trim() !== ''))
      if (last !== undefined) return last._tag !== 'Text'
    }

    return false
  }

  /** What a child that broke off reads: it goes on from where it is, so its work so far is not done twice. */
  static goOnText(input: { readonly task: string }) {
    return [
      'Your turn ended on a tool call, without an answer, and nothing is set to wake you.',
      'Go on from where you stopped, in this thread, and answer with the result.',
      `Task: ${input.task}`,
    ].join('\n\n')
  }

  /** The nudge the resumed child reads: what it did, and the task it must now do. */
  static resumeText(input: { readonly task: string; readonly reason: string }) {
    return [
      `Your last answer left the task unfinished: ${input.reason}`,
      'Do the work now, in this thread, and answer with its result. Do not describe what you would do, and do not ask for another follow-up.',
      `Task: ${input.task}`,
    ].join('\n\n')
  }

  /** The evidence as the judge reads it: the task the child was given, then the answer it ended with. */
  static evidence(input: HandbackEvidence) {
    return [`The subagent was given this task:`, input.task.slice(0, 4_000), '', `It ended its turn with:`, input.answer.slice(0, 8_000)].join('\n')
  }

  /**
   * One reading of one child's answer: the fixed rule first, `decide.ask` only for an answer it cannot name. A judge that
   * abstains (no judge loaded, a refusal, a spent budget, a timeout) reads as `finished`, so a missing judge never
   * restarts a child that did its work.
   */
  static advise = (kernel: KernelShape, evidence: HandbackEvidence): Effect.Effect<Option.Option<HandbackVerdict>> => {
    const kind = HandbackAdvice.classify(evidence.answer)
    if (kind === 'handback') return Effect.succeed(Option.some({ verdict: 'handback' as const, reason: 'the answer says the task is handed back, not done' }))
    return kernel
      .invokeEncoded('decide.ask', {
        question: HandbackAdvice.question,
        criteria: HandbackAdvice.criteria,
        evidence: HandbackAdvice.evidence(evidence),
      })
      .pipe(
        Effect.flatMap(encoded =>
          Option.match(decodeAnswer(encoded), {
            onNone: () => Effect.fail('decide.ask answered a shape delegation cannot read'),
            onSome: answer => Effect.succeed(answer),
          }),
        ),
        Effect.timeoutOption('60 seconds'),
        Effect.map(answer =>
          Option.flatMap(answer, value =>
            Option.map(decodeAnswer(value), (decoded): HandbackVerdict => ({
              verdict: decoded.verdict === 'pass' ? 'finished' : 'handback',
              reason: decoded.reason,
            })),
          ),
        ),
        Effect.catchCause(cause =>
          Effect.logDebug('delegation: the hand-back advice abstained (load a `decide.ask` judge to get one)', cause).pipe(
            Effect.as(Option.none<HandbackVerdict>()),
          ),
        ),
        Effect.withSpan('delegation handback advice', { attributes: { answer: evidence.answer.length } }),
      )
  }
}
