import { UiSchema } from '@effect/ui'
import { Match, Schema } from 'effect'
import { PullRequestTextEditOutput } from '../../contracts/pull-request-text-edit-contract.ts'
import { PullRequestTarget } from '../../domain/pull-request-target.ts'

export const DescriptionMessage = UiSchema.TaggedEnum({
  ClickedEdit: { pullRequest: PullRequestTarget },
  Submitted: { pullRequest: PullRequestTarget },
  Cancelled: { pullRequest: PullRequestTarget },
  ClickedTask: { pullRequest: PullRequestTarget, markerOffset: Schema.Finite, checked: Schema.Boolean },
  CompletedFocus: {},
  SucceededEdit: {
    pullRequest: PullRequestTarget,
    writeId: Schema.Int,
    body: Schema.String,
    expectedBody: Schema.String,
    output: PullRequestTextEditOutput,
  },
  FailedEdit: {
    pullRequest: PullRequestTarget,
    writeId: Schema.Int,
    body: Schema.String,
    expectedBody: Schema.String,
    message: Schema.String,
  },
})
export type DescriptionMessage = typeof DescriptionMessage.Type

export type DescriptionWriteAnswer =
  | { readonly _tag: 'Done' }
  | { readonly _tag: 'ChangedOnForge'; readonly current: string }
  | { readonly _tag: 'Failed'; readonly reason: string }

export const descriptionWriteAnswerOf = (message: Extract<DescriptionMessage, { readonly _tag: 'SucceededEdit' | 'FailedEdit' }>): DescriptionWriteAnswer => {
  if (message._tag === 'FailedEdit') {
    return { _tag: 'Failed', reason: message.message } as const
  }
  const { output } = message
  return Match.value(output).pipe(
    Match.tag('Done', () => ({ _tag: 'Done' }) as const),
    Match.tag('ChangedOnForge', output => ({ _tag: 'ChangedOnForge', current: output.current }) as const),
    Match.tag('NotPermitted', 'Blocked', 'NotFound', 'UnsupportedHost', output => ({ _tag: 'Failed', reason: output.message }) as const),
    Match.tag('SignInRequired', output => ({ _tag: 'Failed', reason: `${output.message} ${output.hint}` }) as const),
    Match.tag('ForgeRequestFailed', output => ({ _tag: 'Failed', reason: `${output.forgeName}: ${output.message}` }) as const),
    Match.exhaustive,
  )
}
