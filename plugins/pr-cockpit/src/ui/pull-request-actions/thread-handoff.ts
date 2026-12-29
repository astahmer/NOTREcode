import { IslandEvents } from '@notrecode/web-plugin'
import { sortChecksFailingFirst } from '../../domain/pull-request-checks.ts'
import type { PullRequestCheck } from '../../domain/pull-request-checks.ts'
import {
  codeSpan,
  fittedFindingPrompt,
  findingDiffBlock,
  findingPlaceText,
  LATER_COMMENTS_NOTE,
  oneLine,
  REVIEW_TEXT_NOTICE,
} from '../pull-request-handoff/bounded-message.ts'
import type { BuiltMessage, FindingForPrompt } from '../pull-request-handoff/bounded-message.ts'

export type { FindingForPrompt } from '../pull-request-handoff/bounded-message.ts'

export interface PullRequestForPrompt {
  readonly number: number
  readonly title: string
  readonly url: string
  readonly headBranch: string
  readonly baseBranch: string
}

export interface FailingCheckForPrompt {
  readonly name: string
  readonly workflow: string | null
  readonly detailsUrl: string | null
}

// oxlint-disable-next-line antislop/no-export-bag -- the prompt handoff seam: the detail panel, handoff messages, the thread links panel and tests build fix-check, conflict and finding prompts through the same helpers
export const pullRequestLine = (verb: string, pullRequest: PullRequestForPrompt): string =>
  `${verb} on pull request #${pullRequest.number} "${oneLine(pullRequest.title)}": ${pullRequest.url}`

export const failingChecksOf = (checks: ReadonlyArray<PullRequestCheck>): ReadonlyArray<FailingCheckForPrompt> =>
  sortChecksFailingFirst(checks)
    .filter(check => check.status === 'failure' || check.status === 'cancelled')
    .map(check => ({ name: check.name, workflow: check.workflow, detailsUrl: check.detailsUrl }))

const checkLine = (check: FailingCheckForPrompt) => {
  const name = check.workflow === null ? check.name : `${check.workflow} / ${check.name}`
  return check.detailsUrl === null ? `- ${name}` : `- ${name}: ${check.detailsUrl}`
}

export const fixChecksPrompt = (pullRequest: PullRequestForPrompt, failingChecks: ReadonlyArray<FailingCheckForPrompt>): string => {
  const ask = `Find out why each one fails, fix the cause, run the checks locally where you can, then push the fix to the \`${pullRequest.headBranch}\` branch.`
  return [
    pullRequestLine('Fix the failing checks', pullRequest),
    '',
    ...(failingChecks.length === 0
      ? [`The failing checks are listed on the pull request’s page. ${ask}`]
      : ['Failing checks:', ...failingChecks.map(checkLine), '', ask]),
  ].join('\n')
}

export const resolveConflictsPrompt = (pullRequest: PullRequestForPrompt): string =>
  [
    pullRequestLine('Resolve the merge conflicts', pullRequest),
    '',
    `Bring the \`${pullRequest.headBranch}\` branch up to date with \`${pullRequest.baseBranch}\` and resolve the conflicts, keeping the intent of both sides. Then run the project’s checks and push \`${pullRequest.headBranch}\`.`,
  ].join('\n')

const fixFindingInstruction = (pullRequest: PullRequestForPrompt): string =>
  `Check that the remark holds. If it does, fix the cause, run the project’s checks, then push the fix to the ${codeSpan(oneLine(pullRequest.headBranch))} branch. If it does not, say why and change nothing.`

export const fixFindingMessage = (pullRequest: PullRequestForPrompt, finding: FindingForPrompt): BuiltMessage => {
  const place = findingPlaceText(finding)
  const diff = findingDiffBlock(finding)
  const fitted = fittedFindingPrompt({
    before: [
      pullRequestLine('Fix the review comment', pullRequest),
      ...(place === null ? [] : [place]),
      ...(diff === null ? [] : [diff.text]),
      'What was said, oldest first:',
    ],
    comments: finding.comments,
    unreadNote: finding.unread ? LATER_COMMENTS_NOTE : null,
    after: [`${REVIEW_TEXT_NOTICE}\n${fixFindingInstruction(pullRequest)}`],
  })
  return { text: fitted.text, cut: fitted.cut || diff?.cut === true }
}

export const fixFindingPrompt = (pullRequest: PullRequestForPrompt, finding: FindingForPrompt): string => fixFindingMessage(pullRequest, finding).text

/**
 * The page command that shows a thread (NOTREcode apps/web/src/web/shell-actions.ts, `thread.open`): a thread open in a
 * tab is focused there, another is shown in the focused thread tab. The page applies it within the same update
 * (`shownNow` in apps/web/src/web/shell/shell-update.ts), so the next command acts on that thread.
 */
export const THREAD_OPEN_PAGE_COMMAND = 'thread.open'

/** The page command that writes into the focused thread's message box and sends nothing (shell-actions.ts, `composer.type`). */
const COMPOSER_TYPE_PAGE_COMMAND = 'composer.type'

export interface ThreadHandoff {
  readonly threadId: string
  readonly threadTitle: string | null
  readonly prompt: string
}

export const threadHandoffEvents = (handoff: ThreadHandoff): ReadonlyArray<IslandEvents> => [
  IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: handoff.threadId } }),
  IslandEvents.RunCommand({
    command: THREAD_OPEN_PAGE_COMMAND,
    input: handoff.threadTitle === null ? { threadId: handoff.threadId } : { threadId: handoff.threadId, title: handoff.threadTitle },
  }),
  IslandEvents.RunCommand({
    command: COMPOSER_TYPE_PAGE_COMMAND,
    input: { text: handoff.prompt, append: true, paragraph: true, thread: handoff.threadId },
  }),
]
