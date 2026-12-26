/* oxlint-disable antislop/no-export-bag -- the title-generation seam: the row menu, the tab menu and their tests share the busy channel, the toast wording and the one guarded call; a namespace class would only add a level between each caller and what it reads. */
import { describeError } from '@notrecode/web-plugin/errors'
import type { KernelClient } from '@notrecode/web-plugin/client'
import { generatingTitles } from '@notrecode/web-plugin/shell-channel'
import type { ToastInput } from '@notrecode/web-plugin/toast'
import { Effect, Match, Option, Schema } from 'effect'

const Renamed = Schema.TaggedStruct('Renamed', {
  threadId: Schema.String,
  title: Schema.String,
  previousTitle: Schema.String,
})
const Unchanged = Schema.TaggedStruct('Unchanged', { threadId: Schema.String })
const Failed = Schema.TaggedStruct('Failed', {
  threadId: Schema.String,
  reason: Schema.String,
  modelNotChosen: Schema.Boolean,
})
const Busy = Schema.TaggedStruct('Busy', { threadId: Schema.String })

export const TitleGenerationOutcome = Schema.Union([Renamed, Unchanged, Failed, Busy])
export type TitleGenerationOutcome = typeof TitleGenerationOutcome.Type

const ThreadTitleResult = Schema.Struct({
  thread: Schema.String,
  title: Schema.String,
  previousTitle: Schema.String,
  outcome: Schema.Literals(['renamed', 'unchanged']),
  model: Schema.String,
})
const decodeResult = Schema.decodeUnknownOption(ThreadTitleResult)

const FailureInfo = Schema.Struct({
  _tag: Schema.String,
  error: Schema.optionalKey(Schema.Struct({ _tag: Schema.String })),
})
const failureTagOf = (error: unknown): string =>
  Option.match(Schema.decodeUnknownOption(FailureInfo)(error), {
    onNone: () => '',
    onSome: info => info.error?._tag ?? info._tag,
  })

/** The threads whose title is being generated now, for the row's shimmer and the second press that does nothing. */
export const generatingTitleIds = (): ReadonlyArray<string> => generatingTitles.current()
export const generatingTitleChanges = generatingTitles.changes

/** Ends the busy mark for a thread the list saw closed, archived or purged while its title was asked for. */
export const clearGeneratingTitle = (threadId: string): void => {
  const current = generatingTitles.current()
  if (current.includes(threadId)) generatingTitles.publish(current.filter(id => id !== threadId))
}

/** What the page's toast says for a title result: Undo for a rename, the server's reason for a failure. */
export const titleOutcomeToast = (outcome: TitleGenerationOutcome): ToastInput | null =>
  Match.valueTags(outcome, {
    Renamed: ({ threadId, title, previousTitle }) => ({
      message: `Renamed thread to “${title}”`,
      action: { label: 'Undo', command: 'thread.rename', input: { threadId, title: previousTitle, expectedTitle: title } },
    }),
    Unchanged: () => ({ message: 'The title still fits' }),
    Failed: ({ reason, modelNotChosen }) => ({
      message: `Could not generate a title: ${reason}`,
      ...(modelNotChosen ? { action: { label: 'Open settings', command: 'settings.section', input: { section: 'config:thread-titles' } } } : {}),
    }),
    Busy: () => null,
  })

/** Calls `threads.generateTitle` once for this thread while no other call runs for it. */
export const generateThreadTitle = (input: { readonly client: KernelClient['Service']; readonly threadId: string }): Effect.Effect<TitleGenerationOutcome> =>
  Effect.suspend((): Effect.Effect<TitleGenerationOutcome> => {
    const { client, threadId } = input
    if (generatingTitles.current().includes(threadId)) return Effect.succeed({ _tag: 'Busy', threadId } as const)
    generatingTitles.publish([...generatingTitles.current(), threadId])
    return client.invokeById('threads.generateTitle', { thread: threadId }).pipe(
      Effect.result,
      Effect.map(result => {
        if (result._tag === 'Failure')
          return {
            _tag: 'Failed',
            threadId,
            reason: describeError(result.failure),
            modelNotChosen: failureTagOf(result.failure) === 'ThreadTitleModelNotChosen',
          } satisfies TitleGenerationOutcome
        const answer = decodeResult(result.success)
        if (answer._tag === 'None')
          return {
            _tag: 'Failed',
            threadId,
            reason: 'the server answered an unexpected title result',
            modelNotChosen: false,
          } satisfies TitleGenerationOutcome
        return answer.value.outcome === 'renamed'
          ? ({ _tag: 'Renamed', threadId, title: answer.value.title, previousTitle: answer.value.previousTitle } satisfies TitleGenerationOutcome)
          : ({ _tag: 'Unchanged', threadId } satisfies TitleGenerationOutcome)
      }),
      Effect.ensuring(Effect.sync(() => clearGeneratingTitle(threadId))),
    )
  })
