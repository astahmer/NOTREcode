import { Match } from 'effect'
import type { PullRequestListProblem } from '../../contracts/pull-request-list-contract.ts'
import type { ForgeHost } from '../../domain/forge-repository.ts'
import { repositorySlug } from '../../domain/forge-repository.ts'

export interface UnreadForge {
  readonly host: ForgeHost
  readonly forgeName: string
}

// oxlint-disable-next-line antislop/no-export-bag -- the list problems seam: the list view, filter picker and list query plus the problem tests share unread forge detection and problem descriptions
export const unreadForgeOf = (problem: PullRequestListProblem): ReadonlyArray<UnreadForge> =>
  Match.valueTags(problem, {
    SignInRequired: signIn => [{ host: signIn.host, forgeName: signIn.forgeName }],
    ForgeRequestFailed: failed => [{ host: failed.host, forgeName: failed.forgeName }],
    RateLimited: limited => [{ host: limited.host, forgeName: limited.forgeName }],
    UnsupportedHost: () => [],
    RepositoryUnreadable: () => [],
    RepositoryNotFound: () => [],
  })

export const unreadForgesOf = (problems: ReadonlyArray<PullRequestListProblem>): ReadonlyArray<UnreadForge> => {
  const byHost = new Map<string, UnreadForge>()
  for (const problem of problems) {
    for (const forge of unreadForgeOf(problem)) {
      if (!byHost.has(forge.host)) {
        byHost.set(forge.host, forge)
      }
    }
  }
  return [...byHost.values()]
}

export interface PullRequestListProblemLine {
  readonly subject: string
  readonly text: string
  readonly hint: string | null
}

const MINUTE_MILLIS = 60_000

const untilReset = (resetAtMillis: number, nowMillis: number): string => {
  const minutes = Math.ceil((resetAtMillis - nowMillis) / MINUTE_MILLIS)
  return minutes <= 0 ? 'now' : `in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`
}

export const describePullRequestListProblem = (problem: PullRequestListProblem, nowMillis: number): PullRequestListProblemLine =>
  Match.valueTags(problem, {
    UnsupportedHost: unsupported => ({ subject: repositorySlug(unsupported.repository), text: unsupported.message, hint: null }),
    RepositoryNotFound: missing => ({ subject: repositorySlug(missing.repository), text: missing.message, hint: null }),
    RepositoryUnreadable: unreadable => ({ subject: unreadable.project.name, text: unreadable.message, hint: null }),
    SignInRequired: signIn => ({ subject: signIn.forgeName, text: signIn.message, hint: signIn.hint }),
    ForgeRequestFailed: failed => ({ subject: failed.forgeName, text: failed.message, hint: null }),
    RateLimited: limited => ({
      subject: limited.forgeName,
      text: `Skipped to save the rest of the rate limit; it resets ${untilReset(limited.resetAt.epochMilliseconds, nowMillis)}`,
      hint: null,
    }),
  })
