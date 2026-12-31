import { CallerGrant } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { reviewsList } from '@notrecode/reviews/contracts'
import { threadsTitles } from '@notrecode/threads/contracts'
import { threadsPlacementFacts } from '@notrecode/threads/facts'
import { trunkCommit, vcsLog, workspacesRevision } from '@notrecode/workspace/contracts'
import { PullRequestRefused, vcsLastFetch, vcsPullRequestOverview } from '@notrecode/workspace/repository-pull-request-contracts'
import { Effect, Option, Schema } from 'effect'
import {
  type ChecksPart,
  type HistoryPart,
  type PartValue,
  type PullRequestsPart,
  type ReviewsPart,
  type SummaryPart,
  type ThreadsPart,
  type UnknownPart,
  projectsSummary,
} from './contracts.ts'

/** Reviews read per project before `capped` says the page was full. */
const reviewsLimit = 100

/** The most rows `vcs.pullRequest.overview` answers: a full page says there may be more. */
const pullRequestsLimit = 50

/** How long one forge answer for a repository is shared: many project summary reads within a minute cost one. */
const pullRequestCacheMillis = 60_000

/** Concurrency of project reads: one summary never fans out past four projects at once. */
const projectConcurrency = 4

const FailureDetails = Schema.Struct({
  message: Schema.optionalKey(Schema.String),
  hint: Schema.optionalKey(Schema.String),
})
const decodeFailureDetails = Schema.decodeUnknownOption(FailureDetails)
const FailureTag = Schema.Struct({ _tag: Schema.String })
const decodeFailureTag = Schema.decodeUnknownOption(FailureTag)

const unknownPart = (reason: 'off' | 'denied', message: string, hint: string): UnknownPart => ({
  _tag: 'Unknown',
  reason,
  message,
  hint,
})

const offPart = (plugin: string, what: string): UnknownPart =>
  unknownPart('off', `The ${plugin} plugin is off, so ${what} cannot be read.`, `Enable it with \`notre plugins enable ${plugin}\`, then retry.`)

const deniedPart = (operation: string, what: string): UnknownPart =>
  unknownPart(
    'denied',
    `Your access does not include \`${operation}\`, so ${what} stays unknown.`,
    `Ask the installation owner to grant \`${operation}\`, or run this on the machine that owns the installation.`,
  )

/** Why a whole part is unavailable before any project is read: its source plugin is off or its read not granted. */
const blockerOf = (part: SummaryPart, loaded: ReadonlySet<string>, grant: ReadonlySet<string> | undefined): UnknownPart | undefined => {
  switch (part) {
    case 'threads': {
      if (!loaded.has(threadsPlacementFacts.id) || !loaded.has(threadsTitles.id)) return offPart('threads', "these projects' threads")
      if (grant !== undefined && !grant.has(threadsTitles.id)) return deniedPart(threadsTitles.id, "these projects' threads")
      return undefined
    }
    case 'reviews': {
      if (!loaded.has(reviewsList.id)) return offPart('reviews', "these projects' waiting reviews")
      if (grant !== undefined && !grant.has(reviewsList.id)) return deniedPart(reviewsList.id, "these projects' waiting reviews")
      return undefined
    }
    case 'pullRequests': {
      if (!loaded.has(vcsPullRequestOverview.id)) return offPart('workspace', "these projects' pull requests")
      if (grant !== undefined && !grant.has(vcsPullRequestOverview.id)) return deniedPart(vcsPullRequestOverview.id, "these projects' pull requests")
      return undefined
    }
    case 'checks': {
      if (!loaded.has(vcsPullRequestOverview.id)) return offPart('workspace', "these projects' checks")
      if (grant !== undefined && !grant.has(vcsPullRequestOverview.id)) return deniedPart(vcsPullRequestOverview.id, "these projects' checks")
      return undefined
    }
    case 'history': {
      if (!loaded.has(vcsLog.id) || !loaded.has(vcsLastFetch.id)) return offPart('workspace', "these projects' history")
      if (grant !== undefined) {
        const missing = [vcsLog.id, vcsLastFetch.id].find(operation => !grant.has(operation))
        if (missing !== undefined) return deniedPart(missing, "these projects' history")
      }
      return undefined
    }
  }
}

const failureTag = (error: unknown): string | undefined => {
  const decoded = decodeFailureTag(error)
  return Option.isSome(decoded) ? decoded.value._tag : undefined
}

const failureUnknown = (error: unknown): UnknownPart => {
  const details = decodeFailureDetails(error)
  const tag = failureTag(error)
  const message = Option.isSome(details) && details.value.message !== undefined ? details.value.message : (tag ?? 'The project summary read failed.')
  const hint =
    Option.isSome(details) && details.value.hint !== undefined ? details.value.hint : 'Retry when the source answers; this project’s other parts stay readable.'
  if (tag === 'VcsRepositoryNotFound') return { _tag: 'Unknown', reason: 'notRepository', message, hint }
  const reason = Schema.is(PullRequestRefused)(error) ? error.reason : undefined
  return { _tag: 'Unknown', reason: reason === undefined || reason === 'notFound' ? 'failed' : reason, message, hint }
}

const canRead = (id: string, loaded: ReadonlySet<string>, grant: ReadonlySet<string> | undefined): boolean =>
  loaded.has(id) && (grant === undefined || grant.has(id))

/** The commit ids a review thread's workspace sits at; empty when no workspace source tells. */
const readThreadCommits = Effect.fn('projects summary thread commits')(function* (
  thread: string,
  loaded: ReadonlySet<string>,
  grant: ReadonlySet<string> | undefined,
) {
  if (!canRead(workspacesRevision.id, loaded, grant)) return []
  const kernel = yield* Kernel
  const result = yield* Effect.result(kernel.invoke(workspacesRevision, { thread }))
  if (result._tag === 'Failure') return []

  return result.success.repos.length > 0 ? result.success.repos.map(repo => repo.commitId) : [result.success.commitId]
})

const readThreads = Effect.fn('projects summary threads')(function* (project: string) {
  const kernel = yield* Kernel
  const { facts } = yield* kernel.invoke(threadsPlacementFacts, { project })
  const working = facts.filter(fact => fact.state === 'working').length
  const waiting = facts.filter(fact => fact.state === 'waiting').length
  const failed = facts.filter(fact => fact.state === 'failed').length
  const byAttention = (left: (typeof facts)[number], right: (typeof facts)[number]) =>
    right.newestSeq - left.newestSeq || left.thread.localeCompare(right.thread)
  const pick = (state: 'waiting' | 'failed' | 'working') =>
    facts
      .filter(fact => fact.state === state)
      .toSorted(byAttention)
      .slice(0, 3)
  const active = [...pick('waiting'), ...pick('failed'), ...pick('working')]
  const titles = new Map<string, string>()
  if (active.length > 0) {
    const answer = yield* kernel.invoke(threadsTitles, { threads: active.map(fact => fact.thread) })
    for (const thread of answer.threads) titles.set(thread.id, thread.title)
  }
  const value: ThreadsPart = {
    _tag: 'Threads',
    working,
    waiting,
    failed,
    waitingIds: facts.filter(fact => fact.state === 'waiting').map(fact => fact.thread),
    items: active.map(fact => ({ id: fact.thread, title: titles.get(fact.thread) ?? '', state: fact.state })),
  }

  return value
})

const readReviews = Effect.fn('projects summary reviews')(function* (project: string) {
  const kernel = yield* Kernel
  const grant = yield* CallerGrant
  const loaded = new Set((yield* kernel.operations).map(operation => operation.id))
  const reviews = yield* kernel.invoke(reviewsList, { status: 'pending', project, limit: reviewsLimit })
  const newest = reviews[0]
  let title = ''
  if (newest !== undefined && canRead(threadsTitles.id, loaded, grant)) {
    const answer = yield* kernel.invoke(threadsTitles, { threads: [newest.threadId] })
    title = answer.threads.find(thread => thread.id === newest.threadId)?.title ?? ''
  }
  const commits = newest === undefined ? [] : yield* readThreadCommits(newest.threadId, loaded, grant)
  const value: ReviewsPart = {
    _tag: 'Reviews',
    waiting: reviews.length,
    newest: newest === undefined ? null : { reviewId: newest.id, threadId: newest.threadId, title, files: newest.files, commits },
    capped: reviews.length >= reviewsLimit,
    threadIds: reviews.map(review => review.threadId),
  }

  return value
})

const readPullRequests = Effect.fn('projects summary pull requests')(function* (project: string) {
  const kernel = yield* Kernel
  const { rows } = yield* kernel.invoke(vcsPullRequestOverview, { root: project, state: 'open', maxAge: pullRequestCacheMillis })
  const value: PullRequestsPart = {
    _tag: 'PullRequests',
    open: rows.length,
    failing: rows.filter(row => row.checks === 'failing').length,
    newest: rows.slice(0, 3),
    capped: rows.length >= pullRequestsLimit,
  }

  return value
})

const readChecks = Effect.fn('projects summary checks')(function* (project: string) {
  const kernel = yield* Kernel
  const { rows } = yield* kernel.invoke(vcsPullRequestOverview, { root: project, state: 'all', maxAge: pullRequestCacheMillis })
  const value: ChecksPart = {
    _tag: 'Checks',
    rows: rows.map(row => ({
      headCommit: row.headCommit,
      mergeCommit: row.mergeCommit,
      head: row.head,
      open: row.state === 'open',
      checks: row.checks,
    })),
  }

  return value
})

const readHistory = Effect.fn('projects summary history')(function* (project: string) {
  const kernel = yield* Kernel
  const { log, fetched } = yield* Effect.all(
    {
      log: kernel.invoke(vcsLog, { root: project, limit: 1, recordedOnly: true }),
      fetched: kernel.invoke(vcsLastFetch, { root: project }),
    },
    { concurrency: 2 },
  )
  const trunk = trunkCommit(log)
  const revision = (trunk === null ? undefined : log.revisions.find(each => each.commitId === trunk)) ?? log.revisions[0]
  const value: HistoryPart = {
    _tag: 'History',
    last:
      revision === undefined
        ? null
        : {
            commitId: revision.commitId,
            shortId: revision.shortId,
            description: revision.description,
            at: Math.round(revision.timestamp),
            author: revision.author,
            bookmarks: revision.bookmarks.map(bookmark => bookmark.name),
          },
    fetchedAt: fetched.at,
  }

  return value
})

const readPart = (part: SummaryPart, project: string): Effect.Effect<PartValue, unknown, Kernel> => {
  switch (part) {
    case 'threads':
      return readThreads(project)
    case 'reviews':
      return readReviews(project)
    case 'pullRequests':
      return readPullRequests(project)
    case 'history':
      return readHistory(project)
    case 'checks':
      return readChecks(project)
  }
}

/** One project's summary part as the caller: source off or ungranted stays Unknown, one failure is Unknown failed. */
export const readProjectsSummary = Effect.fn('projects summary')(function* (input: typeof projectsSummary.input.Type) {
  yield* Effect.annotateCurrentSpan({ part: input.part, projects: input.projects.length })
  const kernel = yield* Kernel
  const grant = yield* CallerGrant
  const loaded = new Set((yield* kernel.operations).map(operation => operation.id))
  const blocked = blockerOf(input.part, loaded, grant)
  if (blocked !== undefined) {
    return { part: input.part, rows: input.projects.map(project => ({ project, value: blocked })) }
  }
  const rows = yield* Effect.forEach(
    input.projects,
    project =>
      readPart(input.part, project).pipe(
        Effect.result,
        Effect.map(result => (result._tag === 'Success' ? { project, value: result.success } : { project, value: failureUnknown(result.failure) })),
      ),
    { concurrency: projectConcurrency },
  )

  return { part: input.part, rows }
})
