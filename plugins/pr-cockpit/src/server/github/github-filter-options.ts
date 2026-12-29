import { Schema } from 'effect'
import type { RepositoryRef } from '../../domain/forge-repository.ts'
import type { PullRequestFilterOptionKind, PullRequestFilterOptions } from '../../domain/pull-request-filter-options.ts'
import type { GitHubGraphqlVariables } from './github-port.ts'

export const GITHUB_FILTER_OPTIONS_REPOSITORY_LIMIT = 20
const GITHUB_FILTER_OPTIONS_PER_REPOSITORY = 50

// GitHub's mentionable users are the people who take part in a repository; it lists no apps there.
const optionSelections = {
  authors: 'options: mentionableUsers(first: $first, query: $search) { pageInfo { hasNextPage } nodes { login avatarUrl } }',
  labels: 'options: labels(first: $first, query: $search, orderBy: { field: NAME, direction: ASC }) { pageInfo { hasNextPage } nodes { name color } }',
} as const satisfies Record<PullRequestFilterOptionKind, string>

const operationNames = { authors: 'PrCockpitAuthorOptions', labels: 'PrCockpitLabelOptions' } as const satisfies Record<PullRequestFilterOptionKind, string>

interface GitHubGraphqlRequest {
  readonly query: string
  readonly variables: GitHubGraphqlVariables
}

// oxlint-disable-next-line antislop/no-export-bag -- the GitHub filter options seam: the GitHub strategy and its tests share the repository limit, filter options request, answer schemas and author and label option mappers
export const gitHubFilterOptionsRequest = (
  kind: PullRequestFilterOptionKind,
  repositories: ReadonlyArray<RepositoryRef>,
  search: string,
): GitHubGraphqlRequest => ({
  query: `query ${operationNames[kind]}($search: String!, $first: Int!${repositories.map((_, index) => `, $owner${index}: String!, $name${index}: String!`).join('')}) {
${repositories.map((_, index) => `  repository${index}: repository(owner: $owner${index}, name: $name${index}) { ${optionSelections[kind]} }`).join('\n')}
}`,
  variables: {
    search,
    first: GITHUB_FILTER_OPTIONS_PER_REPOSITORY,
    ...Object.fromEntries(
      repositories.flatMap(({ owner, name }, index) => [
        [`owner${index}`, owner],
        [`name${index}`, name],
      ]),
    ),
  },
})

const optionsByRepository = <Node extends Schema.Top>(node: Node) =>
  Schema.Record(
    Schema.String,
    Schema.NullOr(
      Schema.Struct({
        options: Schema.NullOr(Schema.Struct({ pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean }), nodes: Schema.Array(Schema.NullOr(node)) })),
      }),
    ),
  )

export const GitHubAuthorOptionsData = optionsByRepository(Schema.Struct({ login: Schema.String, avatarUrl: Schema.String }))

export const GitHubLabelOptionsData = optionsByRepository(Schema.Struct({ name: Schema.String, color: Schema.String }))

interface GitHubOptionsByRepository<Node> {
  readonly [alias: string]: {
    readonly options: { readonly pageInfo: { readonly hasNextPage: boolean }; readonly nodes: ReadonlyArray<Node | null> } | null
  } | null
}

const readsOf = <Node>(data: GitHubOptionsByRepository<Node>): ReadonlyArray<{ readonly nodes: ReadonlyArray<Node>; readonly truncated: boolean }> =>
  Object.values(data).flatMap(repository =>
    repository === null || repository.options === null
      ? []
      : [{ nodes: repository.options.nodes.flatMap(node => (node === null ? [] : [node])), truncated: repository.options.pageInfo.hasNextPage }],
  )

export const toAuthorOptions = (data: typeof GitHubAuthorOptionsData.Type): ReadonlyArray<PullRequestFilterOptions> =>
  readsOf(data).map(({ nodes, truncated }) => ({ authors: nodes, labels: [], truncated }))

export const toLabelOptions = (data: typeof GitHubLabelOptionsData.Type): ReadonlyArray<PullRequestFilterOptions> =>
  readsOf(data).map(({ nodes, truncated }) => ({ authors: [], labels: nodes, truncated }))
