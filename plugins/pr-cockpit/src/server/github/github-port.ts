import { Effect, Schema } from 'effect'
import type { Option } from 'effect'
import type { ForgeRateLimit } from '../../domain/forge-rate-limit.ts'
import { ForgeHost } from '../../domain/forge-repository.ts'

export class GitHubAuthUnavailable extends Schema.TaggedError<GitHubAuthUnavailable, { readonly brand: unique symbol }>()('GitHubAuthUnavailable', {
  host: ForgeHost,
  reason: Schema.Literals(['cli-missing', 'signed-out']),
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(
      Effect.succeed('Install the GitHub CLI (https://cli.github.com) if it is missing, run `gh auth login` for this host, then refresh.'),
    ),
  ),
}) {}

const GitHubRequestFailureKind = Schema.Literals(['time', 'redirects', 'network'])
type GitHubRequestFailureKind = typeof GitHubRequestFailureKind.Type

export class GitHubRequestFailed extends Schema.TaggedError<GitHubRequestFailed, { readonly brand: unique symbol }>()('GitHubRequestFailed', {
  host: ForgeHost,
  status: Schema.NullOr(Schema.Int),
  message: Schema.String,
  hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('Check your network connection and `gh auth status`, then retry.'))),
  refusal: Schema.optionalKey(Schema.String),
  kind: Schema.optionalKey(GitHubRequestFailureKind),
}) {}

export type GitHubPortError = GitHubAuthUnavailable | GitHubRequestFailed

/** One entry of a GraphQL answer's `errors`: GitHub answers 200 and lists what failed here. */
export interface GitHubGraphqlError {
  readonly message: string
  readonly type: string | undefined
}

export interface GitHubGraphqlResponse {
  readonly data: unknown
  readonly errors: ReadonlyArray<GitHubGraphqlError>
  readonly rateLimit: Option.Option<ForgeRateLimit>
}

export interface GitHubRestRequest {
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  readonly path: string
  readonly body?: typeof Schema.Json.Type
}

export interface GitHubRestResponse {
  readonly status: number
  readonly body: typeof Schema.Json.Type
  readonly rateLimit: Option.Option<ForgeRateLimit>
}

export interface GitHubRawRequest {
  readonly path: string
  readonly accept: string
  readonly maxBytes: number
}

export const GitHubRawBody = Schema.TaggedUnion({
  Read: { bytes: Schema.Uint8Array },
  OverLimit: {},
})
export type GitHubRawBody = typeof GitHubRawBody.Type

export interface GitHubRawResponse {
  readonly body: GitHubRawBody
  readonly rateLimit: Option.Option<ForgeRateLimit>
}

export type GitHubGraphqlVariable = string | number | boolean | null | ReadonlyArray<GitHubGraphqlVariable> | { readonly [name: string]: GitHubGraphqlVariable }

export type GitHubGraphqlVariables = Readonly<Record<string, GitHubGraphqlVariable>>

export interface GitHubMarkdownRequest {
  readonly text: string
  readonly mode: 'gfm'
  readonly context: string
}

export interface GitHubPort {
  readonly host: ForgeHost
  readonly graphql: (query: string, variables: GitHubGraphqlVariables) => Effect.Effect<GitHubGraphqlResponse, GitHubPortError>
  readonly rest: (request: GitHubRestRequest) => Effect.Effect<GitHubRestResponse, GitHubPortError>
  readonly raw: (request: GitHubRawRequest) => Effect.Effect<GitHubRawResponse, GitHubPortError>
  readonly markdown: (request: GitHubMarkdownRequest) => Effect.Effect<string, GitHubPortError>
  readonly viewerLogin: Effect.Effect<string, GitHubPortError>
}
