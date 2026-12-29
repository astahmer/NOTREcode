import { KernelClient } from '@notrecode/web-plugin/client'
import { explainError } from '@notrecode/web-plugin/errors'
import { Effect, Option, Schema } from 'effect'
import { prCockpitPullRequestsList, PullRequestListOutput } from '../../contracts/pull-request-list-contract.ts'
import type { PullRequestListCursor, PullRequestListProblem, PullRequestListReadEnd, RepositoryInScope } from '../../contracts/pull-request-list-contract.ts'
import type { ForgeSignIn } from '../../domain/forge-sign-in.ts'
import { repositoryKey } from '../../domain/forge-repository.ts'
import { involvementRank, mergePullRequestReads } from '../../domain/involvement-groups.ts'
import type { PullRequestListEntry } from '../../domain/pull-request.ts'
import { pullRequestTargetKey, pullRequestTargetOf } from '../../domain/pull-request-target.ts'
import { ListPullRequestsArgs } from '../pull-requests/pull-request-list-params.ts'
import { describePullRequestListProblem, unreadForgesOf, unreadForgeOf } from '../pull-requests/pull-request-list-problems.ts'

export const PullRequestListPage = Schema.Struct({
  answer: PullRequestListOutput,
  receivedAtMillis: Schema.Int,
})
export type PullRequestListPage = typeof PullRequestListPage.Type

export const PullRequestListPages = Schema.Struct({
  args: ListPullRequestsArgs,
  pages: Schema.Array(PullRequestListPage),
})
export type PullRequestListPages = typeof PullRequestListPages.Type

export class PullRequestListUnreadable extends Schema.TaggedError<PullRequestListUnreadable, { readonly brand: unique symbol }>()('PullRequestListUnreadable', {
  message: Schema.String,
  hint: Schema.NullOr(Schema.String),
}) {}

// oxlint-disable-next-line antislop/no-export-bag -- the list read seam: the filter picker, list memo and panel plus the list tests share the page schemas, cursor, item extraction and more-page transitions
export const nextPullRequestListCursorOf = (page: PullRequestListPage): Option.Option<PullRequestListCursor> =>
  page.answer._tag === 'Listed' && page.answer.hasMore && page.answer.cursor !== null ? Option.some(page.answer.cursor) : Option.none()

export const pullRequestListItemsOf = (pages: ReadonlyArray<PullRequestListPage>): ReadonlyArray<PullRequestListEntry> =>
  mergePullRequestReads(pages.flatMap(page => (page.answer._tag === 'Listed' ? page.answer.entries : [])))

const LIST_END_MARGIN_MILLIS = 60_000

type ListedOutput = Extract<PullRequestListOutput, { readonly _tag: 'Listed' }>
type ListedPage = PullRequestListPage & { readonly answer: ListedOutput }
type GroupRead = 'authored' | 'reviewing'

const isListedPage = (page: PullRequestListPage): page is ListedPage => page.answer._tag === 'Listed'

const signInProblemOf = (signIn: ForgeSignIn): PullRequestListProblem => ({ _tag: 'SignInRequired', ...signIn })

const entryKeyOf = (entry: PullRequestListEntry): string => pullRequestTargetKey(pullRequestTargetOf(entry))

const hostWasRead = (readEnds: ReadonlyArray<PullRequestListReadEnd>, read: PullRequestListReadEnd['read'], host: string): boolean =>
  readEnds.some(end => end.read === read && end.repositories.some(repository => repository.host === host))

const listEndOfRepository = (readEnds: ReadonlyArray<PullRequestListReadEnd>, repository: PullRequestListEntry['repository']) =>
  readEnds.find(end => end.read === 'list' && end.repositories.some(each => repositoryKey(each) === repositoryKey(repository)))

const groupOfInvolvement = (involvement: PullRequestListEntry['involvement']): GroupRead | null =>
  involvement === 'authored' ? 'authored' : involvement === 'review-requested' ? 'reviewing' : null

const coveredRepositories = (freshRepositories: ReadonlyArray<RepositoryInScope>, heldRepositories: ReadonlyArray<RepositoryInScope>): ReadonlySet<string> => {
  const freshKeys = new Set(freshRepositories.map(scope => repositoryKey(scope.repository)))
  const covered = new Set<string>(freshKeys)
  for (const scope of freshRepositories) {
    if (scope.forkParent !== null) {
      covered.add(repositoryKey(scope.forkParent))
    }
  }
  for (const scope of heldRepositories) {
    if (freshKeys.has(repositoryKey(scope.repository)) && scope.forkParent !== null) {
      covered.add(repositoryKey(scope.forkParent))
    }
  }
  return covered
}

const storedRepositories = (
  freshRepositories: ReadonlyArray<RepositoryInScope>,
  heldRepositories: ReadonlyArray<RepositoryInScope>,
  failedHosts: ReadonlySet<string>,
): ReadonlyArray<RepositoryInScope> => {
  const heldByRepository = new Map<string, RepositoryInScope>()
  for (const scope of heldRepositories) {
    const key = repositoryKey(scope.repository)
    const existing = heldByRepository.get(key)
    if (existing === undefined || (existing.forkParent === null && scope.forkParent !== null)) {
      heldByRepository.set(key, scope)
    }
  }
  const stored: Array<RepositoryInScope> = []
  const storedKeys = new Set<string>()
  const carriedParents = new Map<string, RepositoryInScope>()
  for (const scope of freshRepositories) {
    const key = repositoryKey(scope.repository)
    const held = heldByRepository.get(key)
    const forkParent = scope.forkParent !== null ? scope.forkParent : failedHosts.has(scope.repository.host) && held !== undefined ? held.forkParent : null
    stored.push({ ...scope, forkParent })
    storedKeys.add(key)
    if (forkParent !== null) {
      const parentKey = repositoryKey(forkParent)
      const heldParent = heldByRepository.get(parentKey)
      if (heldParent !== undefined) {
        carriedParents.set(parentKey, heldParent)
      }
    }
  }
  for (const [key, scope] of carriedParents) {
    if (!storedKeys.has(key)) {
      stored.push(scope)
      storedKeys.add(key)
    }
  }
  return stored
}

const mergedCursorOf = (
  freshCursor: Record<string, string> | null,
  unreadHosts: ReadonlySet<string>,
  heldCursor: Record<string, string> | null,
): Record<string, string> | null => {
  const cursor: Record<string, string> = {}
  for (const [host, value] of Object.entries(freshCursor ?? {})) {
    if (!unreadHosts.has(host)) {
      cursor[host] = value
    }
  }
  for (const host of unreadHosts) {
    const value = heldCursor?.[host]
    if (value !== undefined) {
      cursor[host] = value
    }
  }
  return Object.keys(cursor).length === 0 ? null : cursor
}

const combineListedPages = (
  heldPages: ReadonlyArray<ListedPage>,
  fresh: ListedOutput,
  receivedAtMillis: number,
  failedHosts: ReadonlySet<string>,
  covered: ReadonlySet<string>,
): ReadonlyArray<PullRequestListPage> => {
  const failedListHosts = new Set<string>([...failedHosts].filter(host => !hostWasRead(fresh.readEnds, 'list', host)))
  const groupFailed = (host: string, group: GroupRead): boolean => !hostWasRead(fresh.readEnds, group, host)
  const heldByKey = new Map(pullRequestListItemsOf(heldPages).map(entry => [entryKeyOf(entry), entry]))
  const freshKeys = new Set(fresh.entries.map(entryKeyOf))
  const freshEntries = fresh.entries.map(entry => {
    const host = entry.repository.host
    if (!failedHosts.has(host)) {
      return entry
    }
    const held = heldByKey.get(entryKeyOf(entry))
    if (held === undefined || involvementRank(held.involvement) >= involvementRank(entry.involvement)) {
      return entry
    }
    const group = groupOfInvolvement(held.involvement)
    return group !== null && groupFailed(host, group) ? { ...entry, involvement: held.involvement } : entry
  })
  const stays = (entry: PullRequestListEntry): boolean => {
    if (freshKeys.has(entryKeyOf(entry))) {
      return false
    }
    if (!covered.has(repositoryKey(entry.repository))) {
      return false
    }
    const host = entry.repository.host
    if (!failedHosts.has(host)) {
      return false
    }
    if (failedListHosts.has(host)) {
      return true
    }
    const listEnd = listEndOfRepository(fresh.readEnds, entry.repository)
    if (listEnd === undefined) {
      return true
    }
    const group = groupOfInvolvement(entry.involvement)
    if (group === null || !groupFailed(host, group)) {
      return false
    }
    if (listEnd.end._tag === 'Everything') {
      return false
    }
    return entry.updatedAt.epochMilliseconds <= listEnd.end.updatedAt.epochMilliseconds + LIST_END_MARGIN_MILLIS
  }
  const keptByPage = heldPages.map(page => page.answer.entries.filter(stays))
  const firstKept = keptByPage.at(0) ?? []
  const laterPages: ReadonlyArray<PullRequestListPage> = heldPages.slice(1).flatMap((page, index) => {
    const entries = keptByPage[index + 1] ?? []
    return entries.length === 0
      ? []
      : [
          {
            ...page,
            answer: { ...page.answer, entries, problems: [] },
          },
        ]
  })
  const heldCursor = heldPages.at(-1)?.answer.cursor ?? null
  const nextCursor = mergedCursorOf(fresh.cursor, failedListHosts, heldCursor)
  const heldRepositories = heldPages.flatMap(page => page.answer.repositories)
  const firstPage: PullRequestListPage = {
    answer: { ...fresh, repositories: storedRepositories(fresh.repositories, heldRepositories, failedHosts), entries: [...freshEntries, ...firstKept] },
    receivedAtMillis,
  }
  const pages = [firstPage, ...laterPages]
  const lastIndex = pages.length - 1
  return pages.map((page, index) => {
    if (index !== lastIndex || page.answer._tag !== 'Listed') {
      return page
    }
    return {
      ...page,
      answer: { ...page.answer, cursor: nextCursor, hasMore: nextCursor !== null },
    }
  })
}

export const pullRequestListPagesAfter = (
  heldPages: ReadonlyArray<PullRequestListPage>,
  freshPage: PullRequestListPage,
): ReadonlyArray<PullRequestListPage> => {
  const held = heldPages.filter(isListedPage)
  const firstHeld = held.at(0)
  if (firstHeld === undefined) {
    return [freshPage]
  }
  const fresh = freshPage.answer
  if (fresh._tag === 'SignInRequired') {
    if (held.every(page => page.answer.entries.length === 0)) {
      return [freshPage]
    }
    const problems = [...fresh.problems, ...fresh.forges.map(signInProblemOf)]
    const heldRepositories = held.flatMap(page => page.answer.repositories)
    const failedHosts = new Set<string>(unreadForgesOf(problems).map(({ host }) => host))
    for (const scope of heldRepositories) {
      failedHosts.add(scope.repository.host)
      if (scope.forkParent !== null) {
        failedHosts.add(scope.forkParent.host)
      }
    }
    const syntheticFresh: ListedOutput = {
      _tag: 'Listed',
      entries: [],
      repositories: firstHeld.answer.repositories,
      problems,
      totalCount: 0,
      hasMore: false,
      cursor: null,
      rateLimits: firstHeld.answer.rateLimits,
      fetchedAt: firstHeld.answer.fetchedAt,
      readEnds: [],
    }
    return combineListedPages(held, syntheticFresh, freshPage.receivedAtMillis, failedHosts, coveredRepositories(heldRepositories, heldRepositories))
  }
  const failedForges = unreadForgesOf(fresh.problems)
  if (failedForges.length === 0) {
    return [freshPage]
  }
  const failedHosts = new Set<string>(failedForges.map(({ host }) => host))
  const heldRepositories = held.flatMap(page => page.answer.repositories)
  return combineListedPages(held, fresh, freshPage.receivedAtMillis, failedHosts, coveredRepositories(fresh.repositories, heldRepositories))
}

export const pullRequestListMoreFailureOf = (page: PullRequestListPage): PullRequestListUnreadable | null => {
  const answer = page.answer
  const forgeProblems: ReadonlyArray<PullRequestListProblem> =
    answer._tag === 'SignInRequired'
      ? [...answer.problems.filter(problem => unreadForgeOf(problem).length > 0), ...answer.forges.map(signInProblemOf)]
      : answer.problems.filter(problem => unreadForgeOf(problem).length > 0)
  if (forgeProblems.length === 0) {
    return null
  }
  const lines = forgeProblems.map(problem => describePullRequestListProblem(problem, page.receivedAtMillis))
  const hints = lines.flatMap(line => (line.hint === null ? [] : [line.hint]))
  return new PullRequestListUnreadable({
    message: lines.map(line => `${line.subject}: ${line.text}`).join(' '),
    hint: hints.length === 0 ? null : hints.join(' '),
  })
}

export const pullRequestListPagesAfterMore = (
  heldPages: ReadonlyArray<PullRequestListPage>,
  morePage: PullRequestListPage,
): ReadonlyArray<PullRequestListPage> => {
  const held = heldPages.filter(isListedPage)
  const lastHeld = held.at(-1)
  if (lastHeld === undefined) {
    return [morePage]
  }
  const previousCursor = lastHeld.answer.cursor
  const more = morePage.answer
  if (more._tag === 'SignInRequired') {
    const storedProblems = more.problems.filter(problem => unreadForgeOf(problem).length === 0)
    if (storedProblems.length === 0) {
      return held
    }
    return [
      ...held,
      {
        answer: {
          _tag: 'Listed',
          entries: [],
          repositories: lastHeld.answer.repositories,
          problems: storedProblems,
          totalCount: 0,
          hasMore: previousCursor !== null,
          cursor: previousCursor,
          rateLimits: lastHeld.answer.rateLimits,
          fetchedAt: lastHeld.answer.fetchedAt,
          readEnds: [],
        },
        receivedAtMillis: morePage.receivedAtMillis,
      },
    ]
  }
  const failedHosts = new Set<string>(unreadForgesOf(more.problems).map(({ host }) => host))
  const heldByKey = new Map(pullRequestListItemsOf(held).map(entry => [entryKeyOf(entry), entry]))
  const entries = more.entries.map(entry => {
    const heldEntry = heldByKey.get(entryKeyOf(entry))
    return heldEntry !== undefined && involvementRank(heldEntry.involvement) < involvementRank(entry.involvement)
      ? { ...entry, involvement: heldEntry.involvement }
      : entry
  })
  const entryKeys = new Set(entries.map(entryKeyOf))
  const heldWithoutReplaced = held.map(page => ({
    ...page,
    answer: { ...page.answer, entries: page.answer.entries.filter(entry => !entryKeys.has(entryKeyOf(entry))) },
  }))
  const nextCursor = mergedCursorOf(more.cursor, failedHosts, previousCursor)
  const storedProblems = more.problems.filter(problem => failedHosts.size === 0 || unreadForgeOf(problem).length === 0)
  if (failedHosts.size > 0 && entries.length === 0 && storedProblems.length === 0) {
    return held
  }
  return [
    ...heldWithoutReplaced,
    {
      ...morePage,
      answer: { ...more, entries, problems: storedProblems, cursor: nextCursor, hasMore: nextCursor !== null },
      receivedAtMillis: morePage.receivedAtMillis,
    },
  ]
}

export const readPullRequestListPage = Effect.fn('pull request list page read')(function* (
  args: ListPullRequestsArgs,
  cursor: Option.Option<PullRequestListCursor>,
) {
  const client = yield* KernelClient
  const answer = yield* client
    .invoke(
      prCockpitPullRequestsList,
      Option.match(cursor, { onNone: () => ({ ...args, completeGroups: true }), onSome: after => ({ ...args, cursor: after }) }),
    )
    .pipe(
      Effect.mapError(error =>
        error._tag === 'PrCockpitProjectsUnavailable'
          ? new PullRequestListUnreadable({ message: error.message, hint: error.hint })
          : new PullRequestListUnreadable({ message: explainError(error).text, hint: null }),
      ),
    )
  const receivedAtMillis = yield* Effect.clockWith(clock => clock.currentTimeMillis)

  return { answer, receivedAtMillis } satisfies PullRequestListPage
})
