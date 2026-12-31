import type { PrState, StewardConfig } from './contracts.ts'
import type { PrView } from './gh.ts'

const failingConclusions = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'ERROR'])

/** What the steward remembers between checks, beyond the PR snapshot: so a fact is acted on once. */
export interface Seen {
  readonly pr: PrState
  /** The head commit whose failing checks already woke the agent. */
  readonly wokeForChecksAt: string | null
  /** The head commit the branch was last updated for (gh pr update-branch makes a new head). */
  readonly updatedAt: string | null
}

interface FeedbackItem {
  readonly author: string
  readonly state: string | null
  readonly body: string
}

const bounded = (text: string, limit: number) => (text.length > limit ? `${text.slice(0, limit)}…` : text)

/** Reviews and comments in the order gh lists them; an empty approval without text is not feedback to act on. */
const feedbackOf = (view: PrView): ReadonlyArray<FeedbackItem> =>
  [...(view.reviews ?? []), ...(view.comments ?? [])]
    .map(item => ({ author: item.author?.login ?? 'someone', state: item.state ?? null, body: (item.body ?? '').trim() }))
    .filter(item => item.body.length > 0 || item.state === 'CHANGES_REQUESTED')

const checksOf = (total: number, failing: number, pending: boolean): PrState['checks'] => {
  if (total === 0) return 'none'
  if (failing > 0) return 'failing'
  return pending ? 'pending' : 'passing'
}

const snapshot = (view: PrView): PrState => {
  const checks = view.statusCheckRollup ?? []
  const failing = checks.filter(check => failingConclusions.has(check.conclusion ?? check.state ?? ''))
  const pending = checks.some(check => (check.status !== undefined && check.status !== null && check.status !== 'COMPLETED') || check.state === 'PENDING')
  return {
    state: view.state,
    title: view.title ?? '',
    url: view.url ?? null,
    // `gh` prints an empty decision for a pull request no review rule covers.
    review: view.reviewDecision || null,
    mergeState: view.mergeStateStatus ?? null,
    head: view.headRefOid ?? null,
    checks: checksOf(checks.length, failing.length, pending),
    failingChecks: failing.map(check => check.name ?? check.context ?? 'unnamed check'),
    feedback: feedbackOf(view).length,
  }
}

type Plan =
  | { readonly _tag: 'Stop'; readonly phase: 'merged' | 'closed' }
  | { readonly _tag: 'Act'; readonly wake: string | null; readonly updateBranch: boolean }

/**
 * Decides what one check does, from the previous memory and the PR now. Pure, so the rules are tested without gh:
 * merged or closed stops; new feedback (or changes requested on the first look) and newly failing checks wake the agent
 * once with their context; a PR behind its base is updated once per head. Merging is never planned.
 */
export interface Decision {
  readonly plan: Plan
  readonly seen: Seen
}

export const decide = (input: { readonly previous: Seen | null; readonly view: PrView; readonly config: StewardConfig }): Decision => {
  const pr = snapshot(input.view)
  const previous = input.previous
  const config = input.config
  const target = `pull request ${config.repo}#${config.number}`
  if (pr.state === 'MERGED' || pr.state === 'CLOSED')
    return {
      plan: { _tag: 'Stop', phase: pr.state === 'MERGED' ? 'merged' : 'closed' },
      seen: { pr, wokeForChecksAt: previous?.wokeForChecksAt ?? null, updatedAt: previous?.updatedAt ?? null },
    }

  const reasons: Array<string> = []
  const feedback = feedbackOf(input.view)
  const fresh =
    previous === null
      ? pr.review === 'CHANGES_REQUESTED'
        ? feedback.filter(item => item.state === 'CHANGES_REQUESTED')
        : []
      : feedback.slice(previous.pr.feedback)
  if ((config.wakeOnReview ?? true) && fresh.length > 0) {
    reasons.push(
      [
        `Review feedback${pr.review === null ? '' : ` (review: ${pr.review})`}:`,
        ...fresh
          .slice(-10)
          .map(
            item =>
              `- @${item.author}${item.state === null || item.state === 'COMMENTED' ? '' : ` (${item.state})`}: ${bounded(item.body.replace(/\s+/g, ' '), 400) || '(no text)'}`,
          ),
      ].join('\n'),
    )
  }
  const checksFailingNow = pr.checks === 'failing' && pr.head !== previous?.wokeForChecksAt
  if ((config.wakeOnChecks ?? true) && checksFailingNow) reasons.push(`Failing checks on ${pr.head?.slice(0, 7) ?? 'the head'}: ${pr.failingChecks.join(', ')}`)
  const behind = pr.mergeState === 'BEHIND' && (config.keepBranchUpdated ?? true) && pr.head !== previous?.updatedAt
  const wake =
    reasons.length === 0
      ? null
      : [
          `${target} "${pr.title}" needs you.`,
          ...reasons,
          'Fix it on the pull request branch and push; the steward keeps watching. Do not merge: a person merges with prSteward.merge.',
          ...(pr.url === null ? [] : [pr.url]),
        ].join('\n')
  return {
    plan: { _tag: 'Act', wake, updateBranch: behind },
    seen: {
      pr,
      wokeForChecksAt: checksFailingNow && (config.wakeOnChecks ?? true) ? pr.head : pr.checks === 'failing' ? (previous?.wokeForChecksAt ?? null) : null,
      updatedAt: behind ? pr.head : (previous?.updatedAt ?? null),
    },
  }
}

/** `PR o/r#12 "title": OPEN · review CHANGES_REQUESTED · checks failing (lint) · behind base · 3 feedback`. */
export const summarize = (config: StewardConfig, phase: string, pr: PrState | null): string => {
  const target = `pull request ${config.repo}#${config.number}`
  if (pr === null) return `${target}: not checked yet · ${phase}`
  return [
    `${target} "${pr.title}": ${pr.state}`,
    ...(pr.review === null ? [] : [`review ${pr.review}`]),
    `checks ${pr.checks}${pr.failingChecks.length === 0 ? '' : ` (${pr.failingChecks.join(', ')})`}`,
    ...(pr.mergeState === 'BEHIND' ? ['behind base'] : []),
    `${pr.feedback} feedback`,
    phase,
  ].join(' · ')
}
