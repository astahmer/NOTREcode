import { Schema } from 'effect'
import { approvalFactNames, approvalFacts } from './approval-buttons.ts'

/** The approval views in a module of their own: the TUI reads them without the rest of the UI contributions. */

/**
 * One answer an `ApprovalView` offers in place of Approve and Reject: its words, and the page command (`page.*`) or
 * operation id it runs with `input`, whose `$runId` and `$threadId` are filled from the waiting run. `primary` draws it
 * as the card's main button (one at most), `quiet` as a plain secondary one. `cli` is the `notre` line a terminal prints
 * for it, filled the same way: a page command has no terminal spelling of its own.
 */
const ApprovalAction = Schema.Struct({
  label: Schema.NonEmptyString,
  command: Schema.String.check(Schema.isPattern(/^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)+$/u)),
  input: Schema.Record(Schema.String, Schema.Json),
  primary: Schema.optionalKey(Schema.Boolean),
  quiet: Schema.optionalKey(Schema.Boolean),
  cli: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^notre /u))),
  /** What the press does next, in the person's words: the button's tooltip and its accessible description. */
  hint: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
  /**
   * The label when the card answers the question in place (`question`): the action then draws as a secondary link
   * beside the choices instead of the card's main button.
   */
  formLabel: Schema.optionalKey(Schema.NonEmptyString),
})

/**
 * How a run waiting on one tool's approval is answered when the answer is not a yes or a no (a question the agent
 * asks): the waiting card, the TUI's card and the inbox row draw these `actions` in place of Approve, Allow for this
 * thread and Reject (`decide: false`). The plugin that parks the run on `tool` declares it; a tool nobody declares keeps
 * the approval buttons. `question: true` says the wait is a question asked with `questions.ask` on the run's thread: the
 * card reads it (`questions.list`) and answers it in place (`questions.answer`), every surface says "Needs your answer"
 * instead of "Needs approval", and the inbox keeps the question's own row instead of a second one for the run.
 */
export const ApprovalView = Schema.TaggedStruct('ApprovalView', {
  plugin: Schema.NonEmptyString,
  id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9.-]{0,63}$/u)),
  tool: Schema.NonEmptyString,
  decide: Schema.Literal(false),
  question: Schema.optionalKey(Schema.Literal(true)),
  actions: Schema.NonEmptyArray(ApprovalAction).check(Schema.isMaxLength(3)),
}).check(
  Schema.makeFilter(view => {
    const unknown = view.actions
      .flatMap(action => [...approvalFactNames(action.input), ...approvalFactNames(action.cli ?? '')])
      .filter(name => !approvalFacts.includes(name))
    return unknown.length === 0 ? undefined : `a permission request view fills $runId and $threadId, not $${[...new Set(unknown)].join(', $')}`
  }),
  Schema.makeFilter(view =>
    view.actions.filter(action => action.primary === true).length > 1 ? 'a permission request view has one primary action at most' : undefined,
  ),
  Schema.makeFilter(view =>
    view.actions.some(action => action.primary === true && action.quiet === true) ? 'a permission request action is primary or quiet, not both' : undefined,
  ),
)
export type ApprovalView = typeof ApprovalView.Type
