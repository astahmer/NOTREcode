import { Duration, Effect, Fiber, Match, Option, Schema } from 'effect'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { repositoryOfTarget } from '../../domain/pull-request-target.ts'
import type {
  PullRequestFileViewedResult,
  PullRequestFileViewedWrite,
  PullRequestViewedFiles,
  PullRequestViewedFilesReadRequest,
  ViewedFileState,
} from '../../domain/pull-request-viewed-files.ts'
import type { ForgeError, ForgePullRequestNotFound } from '../forge/forge-strategy.ts'
import { acceptedBy } from './github-review-mutations.ts'
import { resultOfGitHubRefusal } from './github-pull-request-actions.ts'
import type { GitHubGraphqlResponse, GitHubGraphqlVariables } from './github-port.ts'

const GITHUB_VIEWED_FILES_PAGE_SIZE = 100

const GITHUB_VIEWED_FILES_PAGE_LIMIT = 3

const GITHUB_VIEWED_FILES_CALL_TIME_LIMIT = Duration.seconds(30)

const GITHUB_VIEWED_FILES_QUERY = `query PrCockpitPullRequestViewedFiles($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      headRefOid
      files(first: ${GITHUB_VIEWED_FILES_PAGE_SIZE}, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { path viewerViewedState }
      }
    }
  }
}`

const GITHUB_MARK_FILE_AS_VIEWED_MUTATION = `mutation PrCockpitMarkFileAsViewed($pullRequestId: ID!, $path: String!) {
  markFileAsViewed(input: { pullRequestId: $pullRequestId, path: $path }) { pullRequest { headRefOid } }
}`

const GITHUB_UNMARK_FILE_AS_VIEWED_MUTATION = `mutation PrCockpitUnmarkFileAsViewed($pullRequestId: ID!, $path: String!) {
  unmarkFileAsViewed(input: { pullRequestId: $pullRequestId, path: $path }) { clientMutationId }
}`

export const GitHubViewedFileState = Schema.Literals(['VIEWED', 'UNVIEWED', 'DISMISSED'])

export type GitHubViewedFileState = typeof GitHubViewedFileState.Type

const GitHubViewedFileNode = Schema.Struct({ path: Schema.String, viewerViewedState: GitHubViewedFileState })

const GitHubViewedFilesPageInfo = Schema.Struct({ hasNextPage: Schema.Boolean, endCursor: Schema.NullOr(Schema.String) })

const GitHubViewedFilesConnection = Schema.Struct({
  pageInfo: GitHubViewedFilesPageInfo,
  nodes: Schema.Array(GitHubViewedFileNode),
})

const GitHubViewedFilesPullRequestData = Schema.Struct({
  headRefOid: Schema.String,
  files: GitHubViewedFilesConnection,
})

const GitHubViewedFilesPageData = Schema.Struct({
  repository: Schema.NullOr(Schema.Struct({ pullRequest: Schema.NullOr(GitHubViewedFilesPullRequestData) })),
})
type GitHubViewedFilesPageData = typeof GitHubViewedFilesPageData.Type

const GitHubMarkFileAsViewedData = Schema.Struct({
  markFileAsViewed: Schema.NullOr(Schema.Struct({ pullRequest: Schema.NullOr(Schema.Struct({ headRefOid: Schema.String })) })),
})
type GitHubMarkFileAsViewedData = typeof GitHubMarkFileAsViewedData.Type

const GitHubUnmarkFileAsViewedData = Schema.Struct({
  unmarkFileAsViewed: Schema.NullOr(Schema.Struct({ clientMutationId: Schema.NullOr(Schema.String) })),
})
type GitHubUnmarkFileAsViewedData = typeof GitHubUnmarkFileAsViewedData.Type

const viewedStates = {
  VIEWED: 'viewed',
  UNVIEWED: 'unviewed',
  DISMISSED: 'changed-since-viewed',
} as const satisfies Record<GitHubViewedFileState, ViewedFileState>

export interface GitHubViewedFilesPage {
  readonly headSha: string
  readonly files: ReadonlyArray<{ readonly path: string; readonly state: ViewedFileState }>
  readonly nextCursor: string | null
  readonly hasNextPage: boolean
}

export const toViewedFileState = (state: GitHubViewedFileState): ViewedFileState => viewedStates[state]

const toGitHubViewedFilesPage = (pullRequest: typeof GitHubViewedFilesPullRequestData.Type): GitHubViewedFilesPage => ({
  headSha: pullRequest.headRefOid,
  files: pullRequest.files.nodes.map(node => ({ path: node.path, state: toViewedFileState(node.viewerViewedState) })),
  nextCursor: pullRequest.files.pageInfo.hasNextPage ? pullRequest.files.pageInfo.endCursor : null,
  hasNextPage: pullRequest.files.pageInfo.hasNextPage,
})

type GitHubViewedFileMutationOutcome =
  | { readonly _tag: 'Accepted'; readonly data: unknown }
  | { readonly _tag: 'Unconfirmed'; readonly message: string }
  | { readonly _tag: 'Forbidden'; readonly message: string }
  | { readonly _tag: 'Refused'; readonly message: string }

type ViewedMarkOutcome = { readonly _tag: 'Return'; readonly value: PullRequestFileViewedResult } | { readonly _tag: 'Proceed'; readonly data: unknown }

export interface GitHubViewedFilesContext {
  readonly runReadQuery: (query: string, variables: GitHubGraphqlVariables) => Effect.Effect<GitHubGraphqlResponse, ForgeError>
  readonly sendMutation: (
    pullRequest: PullRequestTarget,
    what: { readonly name: string; readonly lost: string },
    mutation: string,
    variables: GitHubGraphqlVariables,
    accepted: (data: typeof Schema.Json.Type) => boolean,
  ) => Effect.Effect<GitHubViewedFileMutationOutcome, ForgeError | ForgePullRequestNotFound>
  readonly readActionTarget: (
    pullRequest: PullRequestTarget,
  ) => Effect.Effect<{ readonly id: string; readonly headRefOid: string }, ForgeError | ForgePullRequestNotFound>
  readonly unreadableAnswer: (what: string, response: GitHubGraphqlResponse, reason: string) => ForgeError
  readonly missingPullRequest: (pullRequest: PullRequestTarget, response: GitHubGraphqlResponse) => ForgeError | ForgePullRequestNotFound
}

const unconfirmedMarkMessage = (pullRequest: PullRequestTarget, path: string, headSha: string, reason: string) =>
  `GitHub marked ${path} as viewed on ${pullRequest.repository}#${pullRequest.number} at a head that had moved to ${headSha}, and the mark could not be taken back (${reason}); the file may show as viewed: read the pull request again before you retry.`

const noAnswerResponse = (): GitHubGraphqlResponse => ({ data: null, errors: [], rateLimit: Option.none() })

const withCallTimeLimit = <Value, Error>(call: Effect.Effect<Value, Error>, onTimeout: () => Value): Effect.Effect<Value, Error> =>
  call.pipe(
    Effect.timeoutOrElse({
      duration: GITHUB_VIEWED_FILES_CALL_TIME_LIMIT,
      orElse: () => Effect.succeed(onTimeout()),
    }),
  )

const readViewedFileTarget = (pullRequest: PullRequestTarget, context: GitHubViewedFilesContext) =>
  context.readActionTarget(pullRequest).pipe(
    Effect.timeoutOrElse({
      duration: GITHUB_VIEWED_FILES_CALL_TIME_LIMIT,
      orElse: () => Effect.fail(context.unreadableAnswer('pull request', noAnswerResponse(), 'no answer within 30 seconds')),
    }),
  )

const decodeViewedFilesPage = Schema.decodeUnknownEffect(GitHubViewedFilesPageData)

const decodeMark = Schema.decodeUnknownOption(GitHubMarkFileAsViewedData)

export const readGitHubViewedFiles = Effect.fn('github viewed files read')(function* (
  pullRequest: PullRequestTarget,
  context: GitHubViewedFilesContext,
  request: PullRequestViewedFilesReadRequest = {},
): Effect.fn.Return<PullRequestViewedFiles, ForgeError | ForgePullRequestNotFound> {
  const { owner, name } = repositoryOfTarget(pullRequest)
  const readPage = (
    after: string | null,
  ): Effect.Effect<{ readonly response: GitHubGraphqlResponse; readonly page: GitHubViewedFilesPage }, ForgeError | ForgePullRequestNotFound> =>
    Effect.gen(function* () {
      const response = yield* context.runReadQuery(GITHUB_VIEWED_FILES_QUERY, {
        owner,
        name,
        number: pullRequest.number,
        after,
      })
      const data = yield* decodeViewedFilesPage(response.data).pipe(Effect.mapError(error => context.unreadableAnswer('viewed files', response, error.message)))
      const repository = data.repository
      if (repository === null || repository.pullRequest === null) {
        return yield* context.missingPullRequest(pullRequest, response)
      }

      return { response, page: toGitHubViewedFilesPage(repository.pullRequest) }
    })
  if (request.after !== undefined && request.after !== null) {
    const firstPage = yield* readPage(request.after)
    const listed = firstPage.page
    return {
      headSha: listed.headSha,
      states: Object.fromEntries(listed.files.map(file => [file.path, file.state])),
      truncated: listed.hasNextPage,
      ...(listed.hasNextPage && listed.nextCursor !== null ? { nextCursor: listed.nextCursor } : null),
    }
  }
  for (let attempt = 0; ; attempt += 1) {
    let headSha: string | null = null
    const states = new Map<string, ViewedFileState>()
    let after: string | null = null
    let truncated = false
    let nextCursor: string | null = null
    let headMoved = false
    let lastResponse: GitHubGraphqlResponse | null = null
    for (let page = 0; page < GITHUB_VIEWED_FILES_PAGE_LIMIT; page += 1) {
      const listed: { readonly response: GitHubGraphqlResponse; readonly page: GitHubViewedFilesPage } = yield* readPage(after)
      lastResponse = listed.response
      if (headSha === null) {
        headSha = listed.page.headSha
      } else if (headSha !== listed.page.headSha) {
        headMoved = true
        break
      }
      for (const file of listed.page.files) {
        states.set(file.path, file.state)
      }
      if (!listed.page.hasNextPage) {
        break
      }
      if (listed.page.nextCursor === null) {
        truncated = true
        nextCursor = null
        break
      }
      if (page === GITHUB_VIEWED_FILES_PAGE_LIMIT - 1) {
        truncated = true
        nextCursor = listed.page.nextCursor
        break
      }
      after = listed.page.nextCursor
    }
    const failureResponse = lastResponse ?? { data: null, errors: [], rateLimit: Option.none() }
    if (headMoved) {
      if (attempt === 0) {
        continue
      }
      return yield* context.unreadableAnswer(
        'viewed files',
        failureResponse,
        `the head of pull request ${pullRequest.repository}#${pullRequest.number} moved again while reading its viewed files; read it again`,
      )
    }
    if (headSha === null) {
      return yield* context.unreadableAnswer('viewed files', failureResponse, 'no page read')
    }
    return {
      headSha,
      states: Object.fromEntries(states),
      truncated,
      ...(nextCursor === null ? null : { nextCursor }),
    }
  }
})

export const setGitHubFileViewed = Effect.fn('github file viewed set')(function* (
  pullRequest: PullRequestTarget,
  write: PullRequestFileViewedWrite,
  context: GitHubViewedFilesContext,
): Effect.fn.Return<PullRequestFileViewedResult, ForgeError | ForgePullRequestNotFound> {
  const target = yield* readViewedFileTarget(pullRequest, context)
  if (!write.viewed) {
    const outcome = yield* withCallTimeLimit(
      context.sendMutation(
        pullRequest,
        { name: 'unmarkFileAsViewed', lost: `unmarking ${write.path} on` },
        GITHUB_UNMARK_FILE_AS_VIEWED_MUTATION,
        { pullRequestId: target.id, path: write.path },
        acceptedBy({ document: GITHUB_UNMARK_FILE_AS_VIEWED_MUTATION, field: 'unmarkFileAsViewed' }),
      ),
      () => ({
        _tag: 'Unconfirmed' as const,
        message: `GitHub did not answer the request to unmark ${write.path} on ${pullRequest.repository}#${pullRequest.number} within 30 seconds; the change may have happened. Read the pull request again before you retry.`,
      }),
    )
    return Match.valueTags(outcome, {
      Accepted: () => ({ _tag: 'Done' }) satisfies PullRequestFileViewedResult,
      Unconfirmed: outcome => ({ _tag: 'Unconfirmed', message: outcome.message }) satisfies PullRequestFileViewedResult,
      Forbidden: outcome => resultOfGitHubRefusal(outcome),
      Refused: outcome => resultOfGitHubRefusal(outcome),
    })
  }
  if (target.headRefOid !== write.expectedHeadSha) {
    return { _tag: 'HeadMoved', headSha: target.headRefOid } satisfies PullRequestFileViewedResult
  }
  const markAndVerify = Effect.gen(function* () {
    const outcome = yield* withCallTimeLimit(
      context.sendMutation(
        pullRequest,
        { name: 'markFileAsViewed', lost: `marking ${write.path} as viewed on` },
        GITHUB_MARK_FILE_AS_VIEWED_MUTATION,
        { pullRequestId: target.id, path: write.path },
        acceptedBy({ document: GITHUB_MARK_FILE_AS_VIEWED_MUTATION, field: 'markFileAsViewed' }),
      ),
      () => ({
        _tag: 'Unconfirmed' as const,
        message: `GitHub did not answer the request to mark ${write.path} as viewed on ${pullRequest.repository}#${pullRequest.number} within 30 seconds; the mark may have happened. Read the pull request again before you retry.`,
      }),
    )
    const settled = Match.valueTags(outcome, {
      Unconfirmed: outcome =>
        ({
          _tag: 'Return',
          value: { _tag: 'Unconfirmed', message: outcome.message } satisfies PullRequestFileViewedResult,
        }) satisfies ViewedMarkOutcome,
      Forbidden: outcome => ({ _tag: 'Return', value: resultOfGitHubRefusal(outcome) }) satisfies ViewedMarkOutcome,
      Refused: outcome => ({ _tag: 'Return', value: resultOfGitHubRefusal(outcome) }) satisfies ViewedMarkOutcome,
      Accepted: outcome => ({ _tag: 'Proceed', data: outcome.data }) satisfies ViewedMarkOutcome,
    })
    if (settled._tag === 'Return') {
      return settled.value
    }
    const decoded = decodeMark(settled.data)
    const markedHead = Option.isSome(decoded) ? (decoded.value.markFileAsViewed?.pullRequest?.headRefOid ?? null) : null
    if (markedHead === null) {
      return {
        _tag: 'Unconfirmed',
        message: `GitHub marked ${write.path} as viewed on ${pullRequest.repository}#${pullRequest.number} without saying the pull request’s head, so the mark may cover a commit you did not see: read the pull request again before you retry.`,
      } satisfies PullRequestFileViewedResult
    }
    if (markedHead === write.expectedHeadSha) {
      return { _tag: 'Done' } satisfies PullRequestFileViewedResult
    }
    const rollback = yield* Effect.result(
      withCallTimeLimit(
        context.sendMutation(
          pullRequest,
          { name: 'unmarkFileAsViewed', lost: 'taking back the viewed mark on' },
          GITHUB_UNMARK_FILE_AS_VIEWED_MUTATION,
          { pullRequestId: target.id, path: write.path },
          acceptedBy({ document: GITHUB_UNMARK_FILE_AS_VIEWED_MUTATION, field: 'unmarkFileAsViewed' }),
        ),
        () => ({ _tag: 'Unconfirmed' as const, message: 'no answer within 30 seconds' }),
      ),
    )
    if (rollback._tag === 'Success') {
      if (rollback.success._tag === 'Accepted') {
        return { _tag: 'HeadMoved', headSha: markedHead } satisfies PullRequestFileViewedResult
      }
      return {
        _tag: 'Unconfirmed',
        message: unconfirmedMarkMessage(pullRequest, write.path, markedHead, rollback.success.message),
      } satisfies PullRequestFileViewedResult
    }

    return {
      _tag: 'Unconfirmed',
      message: unconfirmedMarkMessage(pullRequest, write.path, markedHead, rollback.failure.message),
    } satisfies PullRequestFileViewedResult
  })
  const detached = yield* Effect.forkDetach(Effect.exit(markAndVerify))
  const exit = yield* Fiber.join(detached)
  return yield* exit
})
