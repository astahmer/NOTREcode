import type { ApprovalButton } from '@notrecode/runtime-contracts/approval-buttons'
import type { ApprovalView } from '@notrecode/runtime-contracts/ui'
import { ApprovalViews, UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { Option, Schema } from 'effect'
import type { Model } from './model.ts'

/**
 * The answers a run waiting on a tool offers instead of approve and reject (`ApprovalView` in `ui.contributions`), as
 * the TUI's card draws and presses them: one key each, the first free letter of its label.
 */

const decodeList = Schema.decodeUnknownOption(Schema.Array(Schema.Unknown))
const decodeOne = Schema.decodeUnknownOption(UiContribution)
const decodeThreadParams = Schema.decodeUnknownOption(Schema.Struct({ thread: Schema.String }))

/** The approval views among `ui.contributions`; an entry this build cannot read is skipped, never the whole list. */
const read = (contributions: unknown): ReadonlyArray<ApprovalView> =>
  ApprovalViews.of(
    Option.match(decodeList(contributions), {
      onNone: () => [],
      onSome: items => items.flatMap(item => Option.toArray(decodeOne(item))),
    }),
  )

/** One declared answer with the key that presses it. */
interface KeyedAnswer {
  readonly key: string
  readonly answer: ApprovalButton
}

/** Each answer's key: the first letter of its label nobody took yet, else its place (`1`…). */
const keyed = (answers: ReadonlyArray<ApprovalButton>): ReadonlyArray<KeyedAnswer> => {
  const taken = new Set<string>()
  return answers.map((answer, index) => {
    const letter = [...answer.label.toLowerCase()].find(char => /[a-z]/u.test(char) && !taken.has(char))
    const key = letter ?? String(index + 1)
    taken.add(key)
    return { key, answer }
  })
}

/** The answers the pending wait offers, keyed; `undefined` when its tool declares none (the card keeps approve and reject). */
const of = (options: {
  readonly views: ReadonlyArray<ApprovalView>
  readonly tool: string | undefined
  readonly runId: string
  readonly threadId: string | null
}): ReadonlyArray<KeyedAnswer> | undefined => {
  const answers = ApprovalViews.buttons({ views: options.views, tool: options.tool, runId: options.runId, threadId: options.threadId ?? '' })
  return answers === undefined ? undefined : keyed(answers)
}

/**
 * The thread a declared page command opens the questions of, when that is all it does: the TUI's own question card is
 * its questions panel. Any other page command has no terminal view here, and its `cli` line is what the card offers.
 */
const questionsThread = (answer: ApprovalButton): string | undefined => {
  if (answer.command !== 'page.panel.open' || answer.input.kind !== 'questions.questions') return undefined
  const thread = Option.getOrUndefined(decodeThreadParams(answer.input.params))?.thread
  return thread === undefined || thread === '' ? undefined : thread
}

/** The answers the open thread's pending wait offers; `undefined` while nothing waits or its tool declares none. */
const pending = (model: Model): ReadonlyArray<KeyedAnswer> | undefined =>
  model.pending === null ? undefined : of({ views: model.approvalViews, tool: model.pending.tool, runId: model.pending.runId, threadId: model.selected })

export class ApprovalAnswers {
  static readonly read = read
  static readonly pending = pending
  static readonly questionsThread = questionsThread
}
