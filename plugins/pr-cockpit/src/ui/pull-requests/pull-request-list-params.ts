import { Option, Schema } from 'effect'
import { PULL_REQUESTS_PANEL_PARAMS } from '../../contracts/pr-cockpit-panels.ts'
import type { PullRequestsPanelParam } from '../../contracts/pr-cockpit-panels.ts'
import { PullRequestSort } from '../../domain/merge-readiness.ts'
import { normalizeProjectFilter, ProjectFilter } from '../../domain/project-filter.ts'
import { realProjectFilter } from '../../domain/real-projects.ts'
import type { WorkingFolder } from '../../domain/real-projects.ts'
import {
  AuthorFilter,
  ChecksFilter,
  defaultPullRequestFilters,
  DraftFilter,
  InvolvementFilter,
  LabelFilter,
  normalizeLabelFilter,
  PullRequestStateFilter,
  ReviewFilter,
} from '../../domain/pull-request-filters.ts'
import type { PullRequestFilters } from '../../domain/pull-request-filters.ts'

const pullRequestListParamFields = {
  state: PullRequestStateFilter,
  involvement: InvolvementFilter,
  projects: Schema.String,
  draft: DraftFilter,
  review: ReviewFilter,
  checks: ChecksFilter,
  author: AuthorFilter,
  labels: Schema.String,
  sort: PullRequestSort,
  search: Schema.String,
} satisfies Readonly<Record<PullRequestsPanelParam, Schema.Top>>

export const PullRequestListParams = Schema.Struct(pullRequestListParamFields)
export type PullRequestListParams = typeof PullRequestListParams.Type

export const defaultPullRequestListParams: PullRequestListParams = {
  state: defaultPullRequestFilters.state,
  involvement: defaultPullRequestFilters.involvement,
  projects: '',
  draft: defaultPullRequestFilters.draft,
  review: defaultPullRequestFilters.review,
  checks: defaultPullRequestFilters.checks,
  author: defaultPullRequestFilters.author,
  labels: '',
  sort: 'merge-readiness',
  search: '',
}

const readStateParam = Schema.decodeUnknownOption(PullRequestStateFilter)
const readInvolvementParam = Schema.decodeUnknownOption(InvolvementFilter)
const readDraftParam = Schema.decodeUnknownOption(DraftFilter)
const readReviewParam = Schema.decodeUnknownOption(ReviewFilter)
const readChecksParam = Schema.decodeUnknownOption(ChecksFilter)
const readAuthorParam = Schema.decodeUnknownOption(AuthorFilter)
const readLabelsParam = Schema.decodeUnknownOption(Schema.fromJsonString(LabelFilter))
const readProjectsParam = Schema.decodeUnknownOption(Schema.fromJsonString(ProjectFilter))
const readSortParam = Schema.decodeUnknownOption(PullRequestSort)

// oxlint-disable-next-line antislop/no-export-bag -- the list params seam: the list panel, its memo, picked view, last settings and view plus the params tests share param read, write, labels, projects and args helpers
export const writeLabelsParam = (names: ReadonlyArray<string>): string => {
  const labels = normalizeLabelFilter(names)
  return labels.length === 0 ? '' : JSON.stringify(labels)
}

export const labelsOfParams = (params: PullRequestListParams): LabelFilter => Option.getOrElse(readLabelsParam(params.labels), () => [])

export const writeProjectsParam = (paths: ReadonlyArray<string>): string => {
  const projects = normalizeProjectFilter(paths)
  return projects.length === 0 ? '' : JSON.stringify(projects)
}

export const projectsOfParams = (params: PullRequestListParams): ProjectFilter => Option.getOrElse(readProjectsParam(params.projects), () => [])

export const paramsOnRealProjects = (params: PullRequestListParams, workingFolders: ReadonlyArray<WorkingFolder>): PullRequestListParams => ({
  ...params,
  projects: writeProjectsParam(realProjectFilter(projectsOfParams(params), workingFolders)),
})

const readProjectFilter = (text: Readonly<Record<string, string>>): ProjectFilter =>
  text['projects'] === undefined ? [text['project'] ?? ''] : Option.getOrElse(readProjectsParam(text['projects']), () => [])

export const pullRequestFiltersOf = (params: PullRequestListParams): PullRequestFilters => ({ ...params, labels: labelsOfParams(params) })

export const readPullRequestListParams = (text: Readonly<Record<string, string>>): PullRequestListParams => ({
  state: Option.getOrElse(readStateParam(text['state']), () => defaultPullRequestListParams.state),
  involvement: Option.getOrElse(readInvolvementParam(text['involvement']), () => defaultPullRequestListParams.involvement),
  projects: writeProjectsParam(readProjectFilter(text)),
  draft: Option.getOrElse(readDraftParam(text['draft']), () => defaultPullRequestListParams.draft),
  review: Option.getOrElse(readReviewParam(text['review']), () => defaultPullRequestListParams.review),
  checks: Option.getOrElse(readChecksParam(text['checks']), () => defaultPullRequestListParams.checks),
  author: Option.getOrElse(readAuthorParam(text['author']), () => defaultPullRequestListParams.author),
  labels: writeLabelsParam(Option.getOrElse(readLabelsParam(text['labels']), () => [])),
  sort: Option.getOrElse(readSortParam(text['sort']), () => defaultPullRequestListParams.sort),
  search: text['search'] ?? defaultPullRequestListParams.search,
})

export const writePullRequestListParams = (params: PullRequestListParams) =>
  ({
    state: params.state,
    involvement: params.involvement,
    projects: params.projects,
    draft: params.draft,
    review: params.review,
    checks: params.checks,
    author: params.author,
    labels: params.labels,
    sort: params.sort,
    search: params.search,
  }) satisfies Readonly<Record<string, string>>

export const hasPullRequestListParams = (text: Readonly<Record<string, string>>): boolean =>
  [...PULL_REQUESTS_PANEL_PARAMS, 'project'].some(name => text[name] !== undefined)

export const samePullRequestListParams = (left: PullRequestListParams, right: PullRequestListParams): boolean =>
  PULL_REQUESTS_PANEL_PARAMS.every(name => left[name] === right[name])

export const ListPullRequestsArgs = Schema.Struct({
  state: PullRequestStateFilter,
  involvement: InvolvementFilter,
  projects: Schema.optionalKey(ProjectFilter),
  draft: DraftFilter,
  review: ReviewFilter,
  checks: ChecksFilter,
  author: Schema.optionalKey(AuthorFilter),
  labels: Schema.optionalKey(LabelFilter),
  search: Schema.String,
})
export type ListPullRequestsArgs = typeof ListPullRequestsArgs.Type

export const pullRequestListArgsOf = (params: PullRequestListParams): ListPullRequestsArgs => {
  const labels = labelsOfParams(params)
  const projects = projectsOfParams(params)
  return {
    state: params.state,
    involvement: params.involvement,
    draft: params.draft,
    review: params.review,
    checks: params.checks,
    search: params.search.trim(),
    ...(projects.length === 0 ? null : { projects }),
    ...(params.author === '' ? null : { author: params.author }),
    ...(labels.length === 0 ? null : { labels }),
  }
}

export const pullRequestListArgsKey = (args: ListPullRequestsArgs): string =>
  JSON.stringify([
    args.state,
    args.involvement,
    args.projects ?? [],
    args.draft,
    args.review,
    args.checks,
    (args.author ?? '').toLowerCase(),
    (args.labels ?? []).map(name => name.toLowerCase()),
    args.search,
  ])

export const hasNonDefaultFilters = (params: PullRequestListParams): boolean =>
  params.state !== defaultPullRequestListParams.state ||
  params.involvement !== defaultPullRequestListParams.involvement ||
  params.projects !== defaultPullRequestListParams.projects ||
  params.draft !== defaultPullRequestListParams.draft ||
  params.review !== defaultPullRequestListParams.review ||
  params.checks !== defaultPullRequestListParams.checks ||
  params.author !== defaultPullRequestListParams.author ||
  params.labels !== defaultPullRequestListParams.labels
