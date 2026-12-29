import type { Html } from '@effect/ui/html'
import { Match } from 'effect'
import type { PullRequestActivity, ReviewPermissions } from '../../domain/pull-request-activity.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'
import type { MentionSuggestion } from '../../domain/writing-completion.ts'
import type { CloseReopenAction } from './close-reopen.ts'
import type { ShownDiff } from '../../domain/shown-diff.ts'
import { PullRequestDetailPanelMessage } from '../pull-request-detail/pull-request-detail-panel-message.ts'
import type { DiffSettings } from '../pull-request-detail/diff-settings-storage.ts'
import type { ChosenLinesState } from '../pull-request-handoff/chosen-lines-state.ts'
import type { HandoffView } from '../pull-request-handoff/handoff-state.ts'
import type { PullRequestActivityPage, PullRequestActivityUnreadable } from '../queries/get-pull-request-activity.ts'
import { readFailureMessage } from '../queries/read-failure-message.ts'
import type { RemoteAnswer } from '../queries/remote-answer.ts'
import type { ReactorsState } from '../pull-request-reactors/reactor-state.ts'
import type { ReviewMessage } from './pull-request-review-message.ts'
import type { PullRequestReviewState, ReviewFacts } from './pull-request-review-state.ts'

export type ReviewH = Html.H<PullRequestDetailPanelMessage>

export const reviewing = (message: ReviewMessage) => PullRequestDetailPanelMessage.GotReviewMessage({ message })

export interface ReviewContext {
  readonly handoffView: HandoffView | null
  readonly reactors: ReactorsState
  readonly review: PullRequestReviewState
  readonly facts: ReviewFacts
  readonly shownDiff: ShownDiff
  readonly chosenLines: ChosenLinesState
  readonly diffSettings: DiffSettings
  readonly revealedWhitespace: ReadonlyArray<string>
  readonly pullRequest: PullRequestTarget
  readonly pullRequestUrl: string
  readonly baseBranch?: string | null
  readonly newCommits: ReviewFacts['newCommits']
  readonly newestHeadSha: string | null
  readonly permissions: ReviewPermissions
  readonly nowMillis: number
  readonly reviewRightsFailure: string | null
  readonly loadFailure: string | null
  readonly diffFailure: string | null
  readonly refusalNamesLoadedCommit: boolean
  readonly closeReopen?: CloseReopenAction | null
  readonly actionRunning?: boolean
  readonly writingPeople?: ReadonlyArray<MentionSuggestion> | undefined
}

export type ActivityDisplay =
  | { readonly _tag: 'Loading' }
  | { readonly _tag: 'Found'; readonly activity: PullRequestActivity; readonly receivedAtMillis: number; readonly refetchFailure: string | null }
  | { readonly _tag: 'Failed'; readonly message: string }

export const noReviewPermissions: ReviewPermissions = { comment: false, verdicts: [], requestReviewers: false, approvalCounts: false }

const displayOfPage = (page: PullRequestActivityPage, refetchFailure: string | null): ActivityDisplay =>
  page.answer._tag === 'Found'
    ? { _tag: 'Found', activity: page.answer.activity, receivedAtMillis: page.receivedAtMillis, refetchFailure }
    : { _tag: 'Failed', message: readFailureMessage(page.answer) }

export const displayPullRequestActivity = (result: RemoteAnswer<PullRequestActivityPage, PullRequestActivityUnreadable>): ActivityDisplay =>
  Match.valueTags(result, {
    Initial: (): ActivityDisplay => ({ _tag: 'Loading' }),
    Success: (success): ActivityDisplay => displayOfPage(success.value, null),
    Failure: (failure): ActivityDisplay =>
      failure.previous === null ? { _tag: 'Failed', message: failure.failure.message } : displayOfPage(failure.previous, failure.failure.message),
  })
