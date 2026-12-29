import { Schema } from 'effect'
import { COMPLETION_LIMIT, withoutGitHubSearchSyntax } from '../../domain/writing-completion.ts'
import type { MentionSuggestion, ReferenceSuggestion, WritingCompletion } from '../../domain/writing-completion.ts'

export const GITHUB_MENTION_CANDIDATES_QUERY = `query PrCockpitWritingMentions($owner: String!, $name: String!, $number: Int!, $search: String!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) { id }
    mentionableUsers(first: 8, query: $search) {
      pageInfo { hasNextPage }
      nodes { login name }
    }
  }
}`

const REFERENCE_NODE_FIELDS = `number title state`

export const GITHUB_WRITING_REFERENCES_QUERY = `query PrCockpitWritingReferences($owner: String!, $name: String!, $number: Int!, $query: String!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { id } }
  search(query: $query, type: ISSUE, first: 8) {
    pageInfo { hasNextPage }
    nodes {
      ... on Issue { ${REFERENCE_NODE_FIELDS} }
      ... on PullRequest { ${REFERENCE_NODE_FIELDS} }
    }
  }
}`

export const GITHUB_WRITING_REFERENCE_NUMBER_QUERY = `query PrCockpitWritingReferenceNumber($owner: String!, $name: String!, $number: Int!, $exact: Int!, $query: String!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) { id }
    issueOrPullRequest(number: $exact) {
      ... on Issue { ${REFERENCE_NODE_FIELDS} }
      ... on PullRequest { ${REFERENCE_NODE_FIELDS} }
    }
  }
  search(query: $query, type: ISSUE, first: 8) {
    pageInfo { hasNextPage }
    nodes {
      ... on Issue { ${REFERENCE_NODE_FIELDS} }
      ... on PullRequest { ${REFERENCE_NODE_FIELDS} }
    }
  }
}`

const GitHubWritingReferenceNode = Schema.Struct({
  number: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  title: Schema.String,
  state: Schema.Literals(['OPEN', 'CLOSED', 'MERGED']),
})

const GitHubWritingReferencesSearch = Schema.Struct({
  pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean }),
  nodes: Schema.Array(Schema.NullOr(GitHubWritingReferenceNode)),
})

const pullRequestPresence = Schema.NullOr(Schema.Struct({ pullRequest: Schema.NullOr(Schema.Struct({ id: Schema.String })) }))

export const GitHubWritingMentionsData = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      pullRequest: Schema.NullOr(Schema.Struct({ id: Schema.String })),
      mentionableUsers: Schema.Struct({
        pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean }),
        nodes: Schema.Array(Schema.NullOr(Schema.Struct({ login: Schema.String, name: Schema.NullOr(Schema.String) }))),
      }),
    }),
  ),
})

export const GitHubWritingReferencesData = Schema.Struct({
  repository: pullRequestPresence,
  search: GitHubWritingReferencesSearch,
})

export const GitHubWritingReferenceNumberData = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      pullRequest: Schema.NullOr(Schema.Struct({ id: Schema.String })),
      issueOrPullRequest: Schema.NullOr(GitHubWritingReferenceNode),
    }),
  ),
  search: GitHubWritingReferencesSearch,
})

const stateOf = (state: 'OPEN' | 'CLOSED' | 'MERGED'): ReferenceSuggestion['state'] => (state === 'OPEN' ? 'open' : state === 'MERGED' ? 'merged' : 'closed')

const referenceOf = (node: { readonly number: number; readonly title: string; readonly state: 'OPEN' | 'CLOSED' | 'MERGED' }): ReferenceSuggestion => ({
  number: node.number,
  title: node.title,
  state: stateOf(node.state),
})

// oxlint-disable-next-line antislop/no-export-bag -- the GitHub writing completion seam: the GitHub strategy and completion tests share the mention and reference queries, answer schemas, candidate mappers and safe search helper
export const toMentionCandidates = (mentions: {
  readonly pageInfo: { readonly hasNextPage: boolean }
  readonly nodes: ReadonlyArray<{ readonly login: string; readonly name: string | null } | null>
}): WritingCompletion => {
  const candidates: Array<MentionSuggestion> = mentions.nodes.flatMap(node => (node === null ? [] : [{ login: node.login, name: node.name }]))
  return {
    _tag: 'Mention',
    candidates: candidates.slice(0, COMPLETION_LIMIT),
    truncated: mentions.pageInfo.hasNextPage || candidates.length > COMPLETION_LIMIT,
  }
}

export const toReferenceCandidates = (search: {
  readonly pageInfo: { readonly hasNextPage: boolean }
  readonly nodes: ReadonlyArray<{ readonly number: number; readonly title: string; readonly state: 'OPEN' | 'CLOSED' | 'MERGED' } | null>
}): WritingCompletion => {
  const candidates = search.nodes.flatMap(node => (node === null ? [] : [referenceOf(node)]))
  return {
    _tag: 'Reference',
    candidates: candidates.slice(0, COMPLETION_LIMIT),
    truncated: search.pageInfo.hasNextPage || candidates.length > COMPLETION_LIMIT,
  }
}

export const toReferenceNumberCandidates = (
  exact: { readonly number: number; readonly title: string; readonly state: 'OPEN' | 'CLOSED' | 'MERGED' } | null,
  search: {
    readonly pageInfo: { readonly hasNextPage: boolean }
    readonly nodes: ReadonlyArray<{ readonly number: number; readonly title: string; readonly state: 'OPEN' | 'CLOSED' | 'MERGED' } | null>
  },
): WritingCompletion => {
  const found = search.nodes.flatMap(node => (node === null ? [] : [referenceOf(node)]))
  const candidates = exact === null ? found : [referenceOf(exact), ...found.filter(candidate => candidate.number !== exact.number)]
  return {
    _tag: 'Reference',
    candidates: candidates.slice(0, COMPLETION_LIMIT),
    truncated: search.pageInfo.hasNextPage || candidates.length > COMPLETION_LIMIT,
  }
}

export const safeMentionSearch = (search: string): string => withoutGitHubSearchSyntax(search)

export { referenceNumberFor } from '../../domain/writing-completion.ts'
