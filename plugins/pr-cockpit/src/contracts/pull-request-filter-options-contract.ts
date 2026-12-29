import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { PullRequestFilterOptionKind, PullRequestFilterOptions } from '../domain/pull-request-filter-options.ts'
import { PrCockpitProjectsUnavailable, ProjectsInput, PullRequestListProblem, RenamedProjectInput } from './pull-request-list-contract.ts'

export const PULL_REQUEST_FILTER_OPTIONS_LIMIT = 100

export const PullRequestFilterOptionsInput = Schema.Struct({
  kind: PullRequestFilterOptionKind.annotate({ description: 'authors or labels.' }),
  projects: ProjectsInput,
  project: RenamedProjectInput,
  search: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(100))).annotate({ description: 'Words from the login or label to look for.' }),
})
export type PullRequestFilterOptionsInput = typeof PullRequestFilterOptionsInput.Type

export const PullRequestFilterOptionsOutput = Schema.Struct({
  ...PullRequestFilterOptions.fields,
  problems: Schema.Array(PullRequestListProblem),
})
export type PullRequestFilterOptionsOutput = typeof PullRequestFilterOptionsOutput.Type

export const prCockpitPullRequestsFilterOptions = defineOperation({
  id: 'prCockpit.pullRequests.filterOptions',
  kind: 'query',
  exposure: ['ui'],
  description: `The authors or labels that can filter prCockpit.pullRequests.list, read from the repositories of every NOTREcode project, or of the projects given: at most ${PULL_REQUEST_FILTER_OPTIONS_LIMIT}, with truncated when more match, and the forges that could not be read. The list of the other kind is empty. GitHub lists people only: apps such as app/dependabot are missing. Answers are shared for a minute. Read-only.`,
  input: PullRequestFilterOptionsInput,
  output: PullRequestFilterOptionsOutput,
  error: PrCockpitProjectsUnavailable,
})
