import { Command } from '@effect/ui'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Duration, Effect, Option, Schema } from 'effect'
import type { Context } from 'effect'
import { prCockpitPullRequestsWritingCompletion } from '../../contracts/writing-completion-contract.ts'
import { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { MentionSuggestion } from '../../domain/writing-completion.ts'
import { PullRequestDetailPanelMessage } from '../pull-request-detail/pull-request-detail-panel-message.ts'
import { ReviewMessage } from './pull-request-review-message.ts'
import { reviewing } from './review-context.ts'
import { ReviewFieldRef } from './writing-field.ts'
import { WritingCompletionRequest } from './writing-state.ts'

const WRITING_COMPLETION_PAUSE_MILLIS = 200

interface RefsService {
  readonly lookup: (ref: { readonly key: string }) => Effect.Effect<Option.Option<HTMLTextAreaElement>>
}

const isRefsService = (value: unknown): value is RefsService =>
  typeof value === 'object' && value !== null && 'lookup' in value && typeof value.lookup === 'function'

const lookupReviewField = (fieldKey: string): Effect.Effect<Option.Option<HTMLTextAreaElement>> =>
  Effect.contextWith((context: Context.Context<never>) => {
    const refs: unknown = context.mapUnsafe.get('@effect/ui/Renderer/Refs')
    return isRefsService(refs) ? refs.lookup(ReviewFieldRef.at(fieldKey)) : Effect.succeed(Option.none<HTMLTextAreaElement>())
  })

const isInputEventAvailable = (): boolean => typeof InputEvent === 'function'

export class WaitWritingCompletion extends Command.Service<WaitWritingCompletion>()('pr-cockpit/WaitWritingCompletion', {
  args: { fieldKey: Schema.String, request: WritingCompletionRequest },
  success: PullRequestDetailPanelMessage,
  mode: 'switch',
  group: ['fieldKey'],
}) {
  static readonly layer = this.toLayer(({ fieldKey, request }) =>
    Effect.sleep(Duration.millis(WRITING_COMPLETION_PAUSE_MILLIS)).pipe(Effect.as(reviewing(ReviewMessage.WritingCompletionReady({ fieldKey, request })))),
  )
}

export class FindWritingCompletion extends Command.Service<FindWritingCompletion>()('pr-cockpit/FindWritingCompletion', {
  args: { pullRequest: PullRequestTarget, fieldKey: Schema.String, request: WritingCompletionRequest },
  success: PullRequestDetailPanelMessage,
  mode: 'queue',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({
        pullRequest,
        fieldKey,
        request,
      }: {
        readonly pullRequest: PullRequestTarget
        readonly fieldKey: string
        readonly request: WritingCompletionRequest
      }) =>
        client.invoke(prCockpitPullRequestsWritingCompletion, { pullRequest, kind: request.kind, search: request.query.slice(0, 100) }).pipe(
          Effect.match({
            onSuccess: output =>
              reviewing(
                ReviewMessage.WritingCompletionFound({
                  fieldKey,
                  request,
                  completion: output._tag === 'Found' ? output.completion : null,
                }),
              ),
            onFailure: () => reviewing(ReviewMessage.WritingCompletionFound({ fieldKey, request, completion: null })),
          }),
        )
    }),
  )
}

export class ReadWritingCaret extends Command.Service<ReadWritingCaret>()('pr-cockpit/ReadWritingCaret', {
  args: { fieldKey: Schema.String, localPeople: Schema.Array(MentionSuggestion) },
  success: PullRequestDetailPanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(({ fieldKey, localPeople }) =>
    Effect.gen(function* () {
      const found = yield* lookupReviewField(fieldKey)

      const field = Option.getOrNull(found)
      const caret = field?.selectionStart ?? 0
      const selectionEnd = field?.selectionEnd ?? caret
      return reviewing(ReviewMessage.WritingCaretMoved({ fieldKey, caret, selectionEnd, localPeople }))
    }),
  )
}

export class InsertWritingCompletion extends Command.Service<InsertWritingCompletion>()('pr-cockpit/InsertWritingCompletion', {
  args: {
    fieldKey: Schema.String,
    start: Schema.Int,
    end: Schema.Int,
    replacement: Schema.String,
    expected: Schema.String,
    composing: Schema.optionalKey(Schema.Boolean),
  },
  success: PullRequestDetailPanelMessage,
  mode: 'queue',
}) {
  static readonly layer = this.toLayer(({ fieldKey, start, end, replacement, expected, composing }) =>
    Effect.gen(function* () {
      const found = yield* lookupReviewField(fieldKey)

      const field = Option.getOrNull(found)
      if (field !== null && field.value.slice(start, end) === expected) {
        field.focus()
        if (composing === true) {
          field.setRangeText(replacement, start, end, 'end')
          const event = isInputEventAvailable()
            ? new InputEvent('input', { bubbles: true, data: replacement, inputType: 'insertText' })
            : new Event('input', { bubbles: true })
          field.dispatchEvent(event)
        } else {
          field.setSelectionRange(start, end)
          const document = globalThis.document
          if (document !== undefined && typeof document.execCommand === 'function') {
            document.execCommand('insertText', false, replacement)
          }
        }
      }
      return reviewing(ReviewMessage.CompletedWritingInsertion({ fieldKey }))
    }),
  )
}
