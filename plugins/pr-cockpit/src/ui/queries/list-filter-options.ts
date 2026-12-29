import { KernelClient } from '@notrecode/web-plugin/client'
import { explainError } from '@notrecode/web-plugin/errors'
import { Effect, Schema } from 'effect'
import { prCockpitPullRequestsFilterOptions, PullRequestFilterOptionsOutput } from '../../contracts/pull-request-filter-options-contract.ts'
import { PullRequestFilterOptionKind } from '../../domain/pull-request-filter-options.ts'
import { ProjectFilter } from '../../domain/project-filter.ts'
import { PullRequestListUnreadable } from './list-pull-requests.ts'

export const FilterOptionsArgs = Schema.Struct({
  kind: PullRequestFilterOptionKind,
  projects: Schema.optionalKey(ProjectFilter),
  search: Schema.String,
})
export type FilterOptionsArgs = typeof FilterOptionsArgs.Type

export const FoundFilterOptions = Schema.Struct({
  args: FilterOptionsArgs,
  answer: PullRequestFilterOptionsOutput,
  receivedAtMillis: Schema.Int,
})
export type FoundFilterOptions = typeof FoundFilterOptions.Type

export const readFilterOptions = Effect.fn('filter options read')(function* (args: FilterOptionsArgs) {
  const client = yield* KernelClient
  const answer = yield* client
    .invoke(prCockpitPullRequestsFilterOptions, args)
    .pipe(
      Effect.mapError(error =>
        error._tag === 'PrCockpitProjectsUnavailable'
          ? new PullRequestListUnreadable({ message: error.message, hint: error.hint })
          : new PullRequestListUnreadable({ message: explainError(error).text, hint: null }),
      ),
    )
  const receivedAtMillis = yield* Effect.clockWith(clock => clock.currentTimeMillis)

  return { args, answer, receivedAtMillis } satisfies FoundFilterOptions
})
