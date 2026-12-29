import { Cache, Context, Duration, Effect, Exit, Layer } from 'effect'
import { PULL_REQUEST_FILTER_OPTIONS_LIMIT } from '../../contracts/pull-request-filter-options-contract.ts'
import type { PullRequestFilterOptionsInput, PullRequestFilterOptionsOutput } from '../../contracts/pull-request-filter-options-contract.ts'
import type { PrCockpitProjectsUnavailable, PullRequestListProblem } from '../../contracts/pull-request-list-contract.ts'
import { mergePullRequestFilterOptions } from '../../domain/pull-request-filter-options.ts'
import { normalizeProjectFilter } from '../../domain/project-filter.ts'
import type { ProjectFilter } from '../../domain/project-filter.ts'
import { realProjectsInFilter } from '../../domain/real-projects.ts'
import type { PullRequestFilterOptionKind } from '../../domain/pull-request-filter-options.ts'
import { ForgeRateLimits } from '../forge/forge-rate-limits.ts'
import { ForgeRegistry } from '../forge/forge-registry.ts'
import type { ForgeError, ForgeStrategy } from '../forge/forge-strategy.ts'
import { ProjectDirectory } from '../projects/project-directory.ts'
import { Repositories } from '../repositories/repositories.ts'
import { resolveRepositoryScope } from './repository-scope.ts'
import type { ForgeSearchScope } from './repository-scope.ts'

const FILTER_OPTIONS_TIME_TO_LIVE = Duration.minutes(1)

interface FilterOptionsRead {
  readonly kind: PullRequestFilterOptionKind
  readonly projects: ProjectFilter
  readonly search: string
}

const problemOf = (strategy: ForgeStrategy, error: ForgeError): PullRequestListProblem =>
  error._tag === 'ForgeSignInRequired'
    ? { _tag: 'SignInRequired', host: error.host, forgeName: strategy.forgeName, reason: error.reason, message: error.message, hint: error.hint }
    : { _tag: 'ForgeRequestFailed', host: error.host, forgeName: strategy.forgeName, message: error.message }

export interface PullRequestFilterChoicesShape {
  readonly options: (input: PullRequestFilterOptionsInput) => Effect.Effect<PullRequestFilterOptionsOutput, PrCockpitProjectsUnavailable, ProjectDirectory>
}

export class PullRequestFilterChoices extends Context.Service<PullRequestFilterChoices, PullRequestFilterChoicesShape>()(
  'pr-cockpit/server/pull-requests/PullRequestFilterChoices',
) {}

export const makePullRequestFilterChoices: Effect.Effect<PullRequestFilterChoicesShape, never, Repositories | ForgeRegistry | ForgeRateLimits> = Effect.gen(
  function* () {
    const repositories = yield* Repositories
    const registry = yield* ForgeRegistry
    const rateLimits = yield* ForgeRateLimits

    const readForge = Effect.fnUntraced(function* (scope: ForgeSearchScope, { kind, search }: FilterOptionsRead) {
      const { strategy } = scope
      const read = yield* Effect.result(
        strategy.pullRequestFilterOptions({ kind, repositories: scope.repositories, search, limit: PULL_REQUEST_FILTER_OPTIONS_LIMIT }),
      )
      if (read._tag === 'Failure') {
        return { options: [], problems: [problemOf(strategy, read.failure)] }
      }
      yield* rateLimits.record(read.success.rateLimit)

      return { options: [read.success.options], problems: [] }
    })

    const readOptions = Effect.fn('pull request filter choices read')(function* (read: FilterOptionsRead) {
      const projects = yield* (yield* ProjectDirectory).listProjects
      const scope = yield* resolveRepositoryScope(realProjectsInFilter(projects, read.projects), repositories, registry)
      const reads = yield* Effect.forEach(scope.searches, search => readForge(search, read), { concurrency: 'unbounded' })

      const output: PullRequestFilterOptionsOutput = {
        ...mergePullRequestFilterOptions(
          reads.flatMap(({ options }) => options),
          PULL_REQUEST_FILTER_OPTIONS_LIMIT,
        ),
        problems: reads.flatMap(({ problems }) => problems),
      }
      return output
    })

    const answers = yield* Cache.makeWith(readOptions, {
      capacity: 200,
      requireServicesAt: 'lookup',
      timeToLive: exit => (Exit.isSuccess(exit) && exit.value.problems.length === 0 ? FILTER_OPTIONS_TIME_TO_LIVE : Duration.zero),
    })

    const options = (input: PullRequestFilterOptionsInput) =>
      Cache.get(answers, { kind: input.kind, projects: normalizeProjectFilter(input.projects ?? []), search: (input.search ?? '').trim().toLowerCase() })

    return PullRequestFilterChoices.of({ options })
  },
)

export const layerPullRequestFilterChoices = Layer.effect(PullRequestFilterChoices, makePullRequestFilterChoices)
