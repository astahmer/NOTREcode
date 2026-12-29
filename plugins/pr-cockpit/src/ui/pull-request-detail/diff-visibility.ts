import { Match } from 'effect'
import { draftStandingIn } from '../../domain/diff-placement.ts'
import type { ReviewThread } from '../../domain/pull-request-activity.ts'
import type { PullRequestFile } from '../../domain/pull-request-files.ts'
import { isTestFilePath } from '../../domain/test-file.ts'
import { visibleChosenLinesOf } from '../pull-request-handoff/chosen-lines-state.ts'
import type { ReviewField } from '../pull-request-review/pull-request-review-message.ts'
import type { ReviewContext } from '../pull-request-review/review-context.ts'
import type { DiffSettings } from './diff-settings-storage.ts'

const threadPathOfId = (threads: ReadonlyArray<ReviewThread>, threadId: string): string | null => threads.find(thread => thread.id === threadId)?.path ?? null

const threadPathOfComment = (context: Pick<ReviewContext, 'review'>, threads: ReadonlyArray<ReviewThread>, commentId: string): string | null => {
  for (const thread of threads) {
    const comments = [...thread.comments, ...(context.review.laterComments[thread.id]?.comments ?? [])]
    if (comments.some(comment => comment.id === commentId)) {
      return thread.path
    }
  }
  return null
}

const fieldPathOf = (field: ReviewField, context: Pick<ReviewContext, 'review'>, threads: ReadonlyArray<ReviewThread>): string | null =>
  Match.valueTags(field, {
    Line: field => field.anchor.path,
    Reply: field => threadPathOfId(threads, field.threadId),
    Edit: field => (field.place === 'thread' ? threadPathOfComment(context, threads, field.commentId) : null),
    Comment: () => null,
    Summary: () => null,
    Description: () => null,
  })

export interface DiffVisibilityContext {
  readonly review: ReviewContext['review']
  readonly chosenLines: ReviewContext['chosenLines']
  readonly shownDiff: ReviewContext['shownDiff']
}

// oxlint-disable-next-line antislop/no-export-bag -- the diff visibility rules: the detail panel and files view plus visibility tests share open comments, kept test files, visible files and hidden test helpers
export const openCommentPathsOf = (context: DiffVisibilityContext, threads: ReadonlyArray<ReviewThread>): ReadonlySet<string> => {
  const paths = new Set<string>()
  for (const { field } of context.review.drafts.texts) {
    const path = fieldPathOf(field, context, threads)
    if (path !== null) {
      paths.add(path)
    }
  }
  for (const { field } of context.review.drafts.closedTexts) {
    const path = fieldPathOf(field, context, threads)
    if (path !== null) {
      paths.add(path)
    }
  }
  if (context.review.choosing !== null) {
    paths.add(context.review.choosing.path)
  }
  if (context.review.choosingLines !== null) {
    paths.add(context.review.choosingLines.path)
  }
  return paths
}

const missingDraftPathsOf = (files: ReadonlyArray<PullRequestFile>, context: Pick<ReviewContext, 'review'>): ReadonlySet<string> => {
  const paths = new Set<string>()
  const shown = new Set(files.map(file => file.path))
  for (const comment of context.review.drafts.comments) {
    if (shown.has(comment.anchor.path) && draftStandingIn(files, comment) === 'missing') {
      paths.add(comment.anchor.path)
    }
  }
  return paths
}

export const keptTestFilePathsOf = (options: {
  readonly allChanges: boolean
  readonly revealedFiles: ReadonlyArray<string>
  readonly context: DiffVisibilityContext
  readonly threads: ReadonlyArray<ReviewThread>
  readonly missingDraftPaths: ReadonlySet<string>
}): ReadonlySet<string> => {
  const paths = new Set<string>()
  const visibleChoice = visibleChosenLinesOf(options.context.chosenLines, options.context.shownDiff)
  if (visibleChoice !== null) {
    paths.add(visibleChoice.anchor.path)
  }
  if (options.allChanges) {
    for (const path of options.revealedFiles) {
      paths.add(path)
    }
    for (const path of openCommentPathsOf(options.context, options.threads)) {
      paths.add(path)
    }
    for (const path of options.missingDraftPaths) {
      paths.add(path)
    }
  }
  return paths
}

const drawnDiffFiles = (
  files: ReadonlyArray<PullRequestFile>,
  settings: DiffSettings,
  keptTestFilePaths: ReadonlySet<string>,
): ReadonlyArray<PullRequestFile> => (settings.hideTestFiles ? files.filter(file => !isTestFilePath(file.path) || keptTestFilePaths.has(file.path)) : files)

export const visibleDiffFilesOf = (options: {
  readonly files: ReadonlyArray<PullRequestFile>
  readonly settings: DiffSettings
  readonly allChanges: boolean
  readonly revealedFiles: ReadonlyArray<string>
  readonly context: DiffVisibilityContext
  readonly threads: ReadonlyArray<ReviewThread>
}): ReadonlyArray<PullRequestFile> =>
  options.settings.hideTestFiles
    ? drawnDiffFiles(
        options.files,
        options.settings,
        keptTestFilePathsOf({
          allChanges: options.allChanges,
          revealedFiles: options.revealedFiles,
          context: options.context,
          threads: options.threads,
          missingDraftPaths: missingDraftPathsOf(options.files, options.context),
        }),
      )
    : options.files

const hasDiscussionOrUnsentComment = (path: string, threads: ReadonlyArray<ReviewThread>, context: ReviewContext): boolean => {
  if (threads.some(thread => thread.path === path)) {
    return true
  }
  const threadPathsOnFile = new Set(threads.flatMap(thread => (thread.path === path ? [thread.id] : [])))
  const { drafts } = context.review
  return (
    drafts.comments.some(comment => comment.anchor.path === path) ||
    drafts.texts.some(({ field }) => fieldPathOf(field, context, threads) === path) ||
    drafts.closedTexts.some(({ field }) => fieldPathOf(field, context, threads) === path) ||
    drafts.unanswered.some(write => {
      if (write._tag === 'SubmitReview') {
        return write.comments.some(comment => comment.anchor.path === path)
      }
      if (write._tag === 'Reply') {
        return threadPathsOnFile.has(write.threadId)
      }
      return write._tag === 'EditComment' && write.place === 'thread' && threadPathOfComment(context, threads, write.commentId) === path
    })
  )
}

export interface HiddenTestFiles {
  readonly count: number
  readonly withDiscussionOrComments: number
}

export const hiddenTestFilesOf = (options: {
  readonly files: ReadonlyArray<PullRequestFile>
  readonly drawnPaths: ReadonlySet<string>
  readonly threads: ReadonlyArray<ReviewThread>
  readonly context: ReviewContext
}): HiddenTestFiles => {
  const hidden = options.files.filter(file => isTestFilePath(file.path) && !options.drawnPaths.has(file.path))
  return {
    count: hidden.length,
    withDiscussionOrComments: hidden.filter(file => hasDiscussionOrUnsentComment(file.path, options.threads, options.context)).length,
  }
}
