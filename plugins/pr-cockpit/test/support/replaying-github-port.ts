import { Effect, Option, Schema } from 'effect'
import type { ForgeRateLimit } from '../../src/domain/forge-rate-limit.ts'
import { ForgeHost } from '../../src/domain/forge-repository.ts'
import { GitHubRequestFailed } from '../../src/server/github/github-port.ts'
import type {
  GitHubGraphqlError,
  GitHubGraphqlVariables,
  GitHubMarkdownRequest,
  GitHubPort,
  GitHubPortError,
  GitHubRawBody,
  GitHubRawRequest,
  GitHubRestRequest,
} from '../../src/server/github/github-port.ts'

export interface ReplayedGraphqlCall {
  readonly operationName: string
  readonly variables: GitHubGraphqlVariables
}

export type GraphqlReplay =
  | { readonly _tag: 'Answer'; readonly data: unknown; readonly errors?: ReadonlyArray<GitHubGraphqlError>; readonly rateLimit?: ForgeRateLimit }
  | { readonly _tag: 'Failure'; readonly error: GitHubPortError }

export type RestReplay = { readonly _tag: 'Answer'; readonly body: typeof Schema.Json.Type } | { readonly _tag: 'Failure'; readonly error: GitHubPortError }

export type RawReplay =
  | { readonly _tag: 'Answer'; readonly body: GitHubRawBody; readonly rateLimit?: ForgeRateLimit }
  | { readonly _tag: 'Failure'; readonly error: GitHubPortError }

export type MarkdownReplay = { readonly _tag: 'Answer'; readonly html: string } | { readonly _tag: 'Failure'; readonly error: GitHubPortError }

export interface ReplayingGitHubPort {
  readonly port: GitHubPort
  readonly graphqlCalls: () => ReadonlyArray<ReplayedGraphqlCall>
  readonly restCalls: () => ReadonlyArray<GitHubRestRequest>
  readonly rawCalls: () => ReadonlyArray<GitHubRawRequest>
  readonly markdownCalls: () => ReadonlyArray<GitHubMarkdownRequest>
  readonly viewerLookups: () => number
}

const operationNameOf = (query: string): string => /^\s*(?:query|mutation)\s+(?<name>\w+)/u.exec(query)?.groups?.name ?? 'anonymous'

export const makeReplayingGitHubPort = (options: {
  readonly host?: string
  readonly viewer: string | GitHubPortError
  readonly answer?: (call: ReplayedGraphqlCall) => GraphqlReplay
  readonly answerRest?: (request: GitHubRestRequest) => RestReplay
  readonly answerRaw?: (request: GitHubRawRequest) => RawReplay
  readonly answerMarkdown?: (request: GitHubMarkdownRequest) => MarkdownReplay
}): ReplayingGitHubPort => {
  const host = ForgeHost.make(options.host ?? 'github.com')
  const calls: Array<ReplayedGraphqlCall> = []
  const restCalls: Array<GitHubRestRequest> = []
  const rawCalls: Array<GitHubRawRequest> = []
  const markdownCalls: Array<GitHubMarkdownRequest> = []
  let viewerLookups = 0
  const unanswered = (what: string) => ({
    _tag: 'Failure' as const,
    error: new GitHubRequestFailed({ host, status: null, message: `Replaying GitHub port has no answer for ${what}` }),
  })
  const port: GitHubPort = {
    host,
    graphql: (query, variables) =>
      Effect.suspend(() => {
        const call = { operationName: operationNameOf(query), variables }
        calls.push(call)
        const replay = options.answer?.(call) ?? unanswered(call.operationName)
        return replay._tag === 'Failure'
          ? Effect.fail(replay.error)
          : Effect.succeed({ data: replay.data, errors: replay.errors ?? [], rateLimit: Option.fromUndefinedOr(replay.rateLimit) })
      }),
    rest: request =>
      Effect.suspend(() => {
        restCalls.push(request)
        const replay = options.answerRest?.(request) ?? unanswered(`${request.method} ${request.path}`)
        return replay._tag === 'Failure' ? Effect.fail(replay.error) : Effect.succeed({ status: 200, body: replay.body, rateLimit: Option.none() })
      }),
    raw: request =>
      Effect.suspend(() => {
        rawCalls.push(request)
        const replay = options.answerRaw?.(request) ?? unanswered(`GET ${request.path}`)
        return replay._tag === 'Failure'
          ? Effect.fail(replay.error)
          : Effect.succeed({ body: replay.body, rateLimit: Option.fromUndefinedOr(replay.rateLimit) })
      }),
    markdown: request =>
      Effect.suspend(() => {
        markdownCalls.push(request)
        const replay = options.answerMarkdown?.(request) ?? unanswered('POST /markdown')
        return replay._tag === 'Failure' ? Effect.fail(replay.error) : Effect.succeed(replay.html)
      }),
    viewerLogin: Effect.suspend(() => {
      viewerLookups += 1
      return typeof options.viewer === 'string' ? Effect.succeed(options.viewer) : Effect.fail(options.viewer)
    }),
  }
  return {
    port,
    graphqlCalls: () => [...calls],
    restCalls: () => [...restCalls],
    rawCalls: () => [...rawCalls],
    markdownCalls: () => [...markdownCalls],
    viewerLookups: () => viewerLookups,
  }
}
