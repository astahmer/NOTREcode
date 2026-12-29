import { Cache, Context, DateTime, Duration, Effect, Exit, Layer, Match, Option } from 'effect'
import { PULL_REQUEST_LIST_LIMIT_DEFAULT } from '../../contracts/pull-request-list-contract.ts'
import type {
  PrCockpitProjectsUnavailable,
  PullRequestListCursor,
  PullRequestListInput,
  PullRequestListOutput,
  PullRequestListProblem,
  PullRequestListReadEnd,
} from '../../contracts/pull-request-list-contract.ts'
import type { RefetchSignal } from '../../contracts/pull-request-refresh-contracts.ts'
import type { ReviewRequestCountOutput } from '../../contracts/review-request-count-contract.ts'
import type { ForgeSignIn } from '../../domain/forge-sign-in.ts'
import { mergePullRequestReads } from '../../domain/involvement-groups.ts'
import { sortPullRequests } from '../../domain/merge-readiness.ts'
import { normalizeProjectFilter } from '../../domain/project-filter.ts'
import type { ProjectFilter } from '../../domain/project-filter.ts'
import { realProjectsInFilter } from '../../domain/real-projects.ts'
import { AUTHOR_FILTER_ME, matchesPullRequestFilters, normalizeLabelFilter } from '../../domain/pull-request-filters.ts'
import type { PullRequestFilters } from '../../domain/pull-request-filters.ts'
import type { PullRequestListEntry } from '../../domain/pull-request.ts'
import { ForgeRateLimits } from '../forge/forge-rate-limits.ts'
import { ForgeRegistry } from '../forge/forge-registry.ts'
import type { PullRequestSearchReadEnd } from '../forge/forge-strategy.ts'
import { ProjectDirectory } from '../projects/project-directory.ts'
import { Repositories } from '../repositories/repositories.ts'
import { RefetchSignals } from './refetch-signals.ts'
import { resolveRepositoryScope } from './repository-scope.ts'
import type { ForgeSearchScope } from './repository-scope.ts'

type ReadInitiator = 'user' | 'background'

const LIST_ANSWER_TIME_TO_LIVE = Duration.seconds(30)

interface PullRequestListRead extends PullRequestFilters {
  readonly projects: ProjectFilter
  readonly limit: number
  readonly cursor: PullRequestListCursor | null
  readonly completeGroups: boolean
  readonly initiator: ReadInitiator
}

const toListRead = (input: PullRequestListInput, initiator: ReadInitiator): PullRequestListRead => ({
  state: input.state ?? 'open',
  involvement: input.involvement ?? 'all',
  draft: input.draft ?? 'any',
  review: input.review ?? 'any',
  checks: input.checks ?? 'any',
  author: (input.author ?? '').toLowerCase(),
  labels: normalizeLabelFilter((input.labels ?? []).map(name => name.toLowerCase())),
  search: (input.search ?? '').trim(),
  projects: normalizeProjectFilter(input.projects ?? []),
  limit: input.limit ?? PULL_REQUEST_LIST_LIMIT_DEFAULT,
  cursor: input.cursor ?? null,
  completeGroups: input.completeGroups === true && (input.involvement ?? 'all') === 'all' && input.cursor === undefined,
  initiator,
})

type ForgeReadOutcome =
  | {
      readonly _tag: 'Read'
      readonly entries: ReadonlyArray<PullRequestListEntry>
      readonly totalCount: number
      readonly cursor: Option.Option<string>
      readonly readEnds: ReadonlyArray<PullRequestSearchReadEnd>
    }
  | { readonly _tag: 'SignInRequired'; readonly signIn: ForgeSignIn }
  | { readonly _tag: 'Problem'; readonly problem: PullRequestListProblem }
  | { readonly _tag: 'Skipped'; readonly problem: Extract<PullRequestListProblem, { readonly _tag: 'RateLimited' }> }

const problemsOf = (outcome: ForgeReadOutcome): ReadonlyArray<PullRequestListProblem> =>
  Match.valueTags(outcome, {
    Read: () => [],
    SignInRequired: outcome => [{ _tag: 'SignInRequired', ...outcome.signIn } satisfies PullRequestListProblem],
    Problem: outcome => [outcome.problem],
    Skipped: outcome => [outcome.problem],
  })

type ForgeGroupReadName = Exclude<PullRequestListReadEnd['read'], 'list'>

interface ForgeGroupRead {
  readonly read: ForgeGroupReadName
  readonly outcome: ForgeReadOutcome
}

interface ForgeListRead {
  readonly main: ForgeReadOutcome
  readonly groups: ReadonlyArray<ForgeGroupRead>
}

const sayTheSame = (left: PullRequestListProblem, right: PullRequestListProblem): boolean =>
  left._tag === 'ForgeRequestFailed' && right._tag === 'ForgeRequestFailed' ? left.message === right.message : left._tag === right._tag

const forgeProblemsOf = ({ main, groups }: ForgeListRead): ReadonlyArray<PullRequestListProblem> => {
  const problems = [main, ...groups.map(group => group.outcome)].flatMap(problemsOf)
  return problems.filter((problem, index) => problems.findIndex(each => sayTheSame(each, problem)) === index)
}

const readEndsOf = (read: PullRequestListReadEnd['read'], outcome: ForgeReadOutcome): ReadonlyArray<PullRequestListReadEnd> =>
  outcome._tag === 'Read' ? outcome.readEnds.map(({ repositories, end }) => ({ read, repositories, end })) : []

interface PullRequestListAnswer {
  readonly output: PullRequestListOutput
  readonly skippedAForge: boolean
}

export interface PullRequestListShape {
  readonly list: (input: PullRequestListInput) => Effect.Effect<PullRequestListOutput, PrCockpitProjectsUnavailable, ProjectDirectory>
  readonly reviewRequestCount: Effect.Effect<ReviewRequestCountOutput, PrCockpitProjectsUnavailable, ProjectDirectory>
  readonly invalidate: Effect.Effect<{ readonly invalidatedAt: DateTime.Utc }>
  readonly forgetAnswers: Effect.Effect<void>
}

export class PullRequestList extends Context.Service<PullRequestList, PullRequestListShape>()('pr-cockpit/server/pull-requests/PullRequestList') {}

export const makePullRequestList: Effect.Effect<PullRequestListShape, never, Repositories | ForgeRegistry | RefetchSignals | ForgeRateLimits> = Effect.gen(
  function* () {
    const repositories = yield* Repositories
    const registry = yield* ForgeRegistry
    const refetchSignals = yield* RefetchSignals
    const rateLimits = yield* ForgeRateLimits

    const readForge = Effect.fnUntraced(function* (search: ForgeSearchScope, read: PullRequestListRead, filters: PullRequestFilters) {
      const { strategy } = search
      const known = yield* rateLimits.latest(strategy.host)
      if (read.initiator === 'background' && Option.isSome(known) && !(yield* rateLimits.allowsBackgroundRead(strategy.host))) {
        return {
          _tag: 'Skipped',
          problem: { _tag: 'RateLimited', host: strategy.host, forgeName: strategy.forgeName, resetAt: known.value.resetAt },
        } satisfies ForgeReadOutcome
      }
      const after = Option.fromUndefinedOr(read.cursor?.[strategy.host])
      const page = yield* Effect.result(strategy.listPullRequests({ repositories: search.repositories, filters, limit: read.limit, after }))
      if (page._tag === 'Failure') {
        const error = page.failure
        return error._tag === 'ForgeSignInRequired'
          ? ({
              _tag: 'SignInRequired',
              signIn: { host: error.host, forgeName: strategy.forgeName, reason: error.reason, message: error.message, hint: error.hint },
            } satisfies ForgeReadOutcome)
          : ({
              _tag: 'Problem',
              problem: { _tag: 'ForgeRequestFailed', host: error.host, forgeName: strategy.forgeName, message: error.message },
            } satisfies ForgeReadOutcome)
      }
      yield* rateLimits.record(page.success.rateLimit)

      return {
        _tag: 'Read',
        entries: page.success.entries.filter(entry => matchesPullRequestFilters(entry, filters)),
        totalCount: page.success.totalCount,
        cursor: page.success.cursor,
        readEnds: page.success.readEnds,
      } satisfies ForgeReadOutcome
    })

    const readForgeList = Effect.fnUntraced(function* (search: ForgeSearchScope, read: PullRequestListRead, filters: PullRequestFilters) {
      if (!read.completeGroups) {
        return { main: yield* readForge(search, read, filters), groups: [] } satisfies ForgeListRead
      }
      const groupReads: Array<Effect.Effect<ForgeGroupRead>> = [
        ...(filters.author === AUTHOR_FILTER_ME
          ? []
          : [
              Effect.map(readForge(search, read, { ...filters, involvement: 'reviewing' }), (outcome): ForgeGroupRead => ({
                read: 'reviewing',
                outcome,
              })),
            ]),
        ...(filters.author === ''
          ? [
              Effect.map(readForge(search, read, { ...filters, involvement: 'authored' }), (outcome): ForgeGroupRead => ({
                read: 'authored',
                outcome,
              })),
            ]
          : []),
      ]
      const [main, ...groups] = yield* Effect.all([readForge(search, read, filters), ...groupReads], { concurrency: 'unbounded' })

      return { main, groups: main._tag === 'Read' ? groups : [] } satisfies ForgeListRead
    })

    const readList = Effect.fn('pull request list read')(function* (read: PullRequestListRead) {
      const { initiator: _initiator, projects: projectFilter, limit: _limit, cursor, completeGroups: _completeGroups, ...filters } = read
      const projects = yield* (yield* ProjectDirectory).listProjects
      const scope = yield* resolveRepositoryScope(realProjectsInFilter(projects, projectFilter), repositories, registry)
      const searches = cursor === null ? scope.searches : scope.searches.filter(search => Object.hasOwn(cursor, search.strategy.host))
      const forgeLists = yield* Effect.forEach(searches, search => readForgeList(search, read, filters), { concurrency: 'unbounded' })
      const outcomes = forgeLists.map(({ main }) => main)
      const everyOutcome = forgeLists.flatMap(({ main, groups }) => [main, ...groups.map(group => group.outcome)])

      const entries = mergePullRequestReads(everyOutcome.flatMap(outcome => (outcome._tag === 'Read' ? outcome.entries : [])))
      const signIns = outcomes.flatMap(outcome => (outcome._tag === 'SignInRequired' ? [outcome.signIn] : []))
      const skippedAForge = everyOutcome.some(outcome => outcome._tag === 'Skipped')
      const attempted = outcomes.filter(outcome => outcome._tag !== 'Skipped').length
      if (entries.length === 0 && signIns.length > 0 && signIns.length === attempted) {
        const answer: PullRequestListAnswer = { output: { _tag: 'SignInRequired', forges: signIns, problems: scope.problems }, skippedAForge }
        return answer
      }
      const nextCursor = Object.fromEntries(
        searches.flatMap((search, index) => {
          const outcome = outcomes[index]
          return outcome?._tag === 'Read' && Option.isSome(outcome.cursor) ? [[search.strategy.host, outcome.cursor.value]] : []
        }),
      )
      const output: PullRequestListOutput = {
        _tag: 'Listed',
        entries: sortPullRequests(entries, 'merge-readiness'),
        repositories: scope.repositories,
        problems: [...scope.problems, ...forgeLists.flatMap(forgeProblemsOf)],
        totalCount: outcomes.reduce((total, outcome) => total + (outcome._tag === 'Read' ? outcome.totalCount : 0), 0),
        hasMore: Object.keys(nextCursor).length > 0,
        cursor: Object.keys(nextCursor).length > 0 ? nextCursor : null,
        rateLimits: yield* rateLimits.known,
        readEnds: forgeLists.flatMap(({ main, groups }) => [...readEndsOf('list', main), ...groups.flatMap(({ read, outcome }) => readEndsOf(read, outcome))]),
        fetchedAt: yield* DateTime.now,
      }

      const answer: PullRequestListAnswer = { output, skippedAForge }
      return answer
    })

    const answers = yield* Cache.makeWith(readList, {
      capacity: 200,
      requireServicesAt: 'lookup',
      timeToLive: exit => (Exit.isSuccess(exit) && !exit.value.skippedAForge ? LIST_ANSWER_TIME_TO_LIVE : Duration.zero),
    })

    const readThroughCache = (input: PullRequestListInput, initiator: ReadInitiator) =>
      Effect.map(Cache.get(answers, toListRead(input, initiator)), answer => answer.output)

    const list = (input: PullRequestListInput) => readThroughCache(input, 'user')

    const listInBackground = (input: PullRequestListInput) =>
      Effect.gen(function* () {
        const shared = yield* Cache.getOption(answers, toListRead(input, 'user'))

        return Option.isSome(shared) ? shared.value.output : yield* readThroughCache(input, 'background')
      })

    const reviewRequestCount = Effect.gen(function* () {
      const output = yield* listInBackground({ state: 'open', involvement: 'reviewing' })

      const count: ReviewRequestCountOutput =
        output._tag === 'Listed'
          ? { count: output.totalCount, problems: output.problems }
          : { count: 0, problems: [...output.problems, ...output.forges.map(signIn => ({ _tag: 'SignInRequired', ...signIn }) as const)] }
      return count
    }).pipe(Effect.withSpan('pull request list review request count'))

    const forgetAnswers = Cache.invalidateAll(answers)

    const invalidate = Effect.gen(function* () {
      yield* forgetAnswers
      const invalidatedAt = yield* DateTime.now
      const signal: RefetchSignal = { reason: 'invalidated', at: invalidatedAt }
      yield* refetchSignals.publish(signal)

      return { invalidatedAt }
    }).pipe(Effect.withSpan('pull request list invalidate'))

    return PullRequestList.of({ list, reviewRequestCount, invalidate, forgetAnswers })
  },
)

export const layerPullRequestList = Layer.effect(PullRequestList, makePullRequestList)
