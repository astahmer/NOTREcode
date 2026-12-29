import { Secrets } from '@notrecode/runtime-contracts/secrets'
import { Effect, Option, Redacted, Schema } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { ForgeAnswers } from './forge-answers.ts'
import type { AuthorizedAddress, RepositoryFile } from './pull-request-image.ts'
import { forgeGitAccess, type ForgePullRequest } from './pull-request-fetch.ts'
import { pullRequestAlias, PullRequestRefused, type PullRequestSummary } from './pull-request-contracts.ts'
import type { PullRequestMergeMethod } from './repository-pull-request-contracts.ts'

const GitHubPullRequest = Schema.Struct({
  number: Schema.Int.check(Schema.isGreaterThan(0)),
  title: Schema.String,
  html_url: Schema.String,
  state: Schema.Literals(['open', 'closed']),
  head: Schema.Struct({ ref: Schema.String }),
  base: Schema.Struct({ ref: Schema.String }),
})
type GitHubPullRequest = typeof GitHubPullRequest.Type
const decodePullRequests = Schema.decodeUnknownEffect(Schema.Array(GitHubPullRequest))

const refused = (message: string, hint: string) => new PullRequestRefused({ message, hint })

const convert = (pr: GitHubPullRequest): PullRequestSummary => ({
  number: pr.number,
  title: pr.title,
  url: pr.html_url,
  state: pr.state,
  head: pr.head.ref,
  base: pr.base.ref,
})

/** A bounded, single-line slice of a response body: enough to say why, never a wholesale payload. */
const detail = (body: string) => body.replace(/\s+/gu, ' ').trim().slice(0, 200)

const GitHubSearchIssue = Schema.Struct({
  number: Schema.Int.check(Schema.isGreaterThan(0)),
  title: Schema.String,
  html_url: Schema.String,
  state: Schema.Literals(['open', 'closed']),
  user: Schema.optionalKey(Schema.NullOr(Schema.Struct({ login: Schema.String }))),
  updated_at: Schema.String,
  pull_request: Schema.optionalKey(Schema.Struct({ merged_at: Schema.optionalKey(Schema.NullOr(Schema.String)) })),
})
const GitHubSearchResult = Schema.Struct({ items: Schema.Array(GitHubSearchIssue) })
const decodeGitHubSearch = Schema.decodeUnknownEffect(GitHubSearchResult)

const GitHubPullRequestFile = Schema.Struct({
  filename: Schema.String,
  status: Schema.String,
  additions: Schema.Int,
  deletions: Schema.Int,
})
const decodeGitHubFiles = Schema.decodeUnknownEffect(Schema.Array(GitHubPullRequestFile))

const unreadable = (what: string) =>
  refused(`GitHub answered ${what} this operation does not recognize.`, 'Retry once; if it keeps happening the GitHub API changed.')

/** One pull request with the commits its code is read at; a deleted fork leaves `head.repo` null. */
const GitHubPullRequestCommits = Schema.Struct({
  number: Schema.Int.check(Schema.isGreaterThan(0)),
  title: Schema.String,
  html_url: Schema.String,
  state: Schema.Literals(['open', 'closed']),
  merged_at: Schema.NullOr(Schema.String),
  user: Schema.NullOr(Schema.Struct({ login: Schema.String })),
  head: Schema.Struct({ ref: Schema.String, sha: Schema.String, repo: Schema.NullOr(Schema.Struct({ full_name: Schema.String })) }),
  base: Schema.Struct({ ref: Schema.String, sha: Schema.String, repo: Schema.Struct({ full_name: Schema.String }) }),
})
const decodePullRequestCommits = Schema.decodeUnknownEffect(GitHubPullRequestCommits)

const decodeMerged = Schema.decodeUnknownEffect(Schema.Struct({ sha: Schema.optionalKey(Schema.NullOr(Schema.String)) }))

export interface GitHubForgeOptions {
  readonly owner: string
  readonly repo: string
  /** The `secret:ALIAS` reference; resolved server-side per call and never returned. */
  readonly secret: string
  /** The transport: a recorded fixture in tests, the fetch client in an installation. */
  readonly client: HttpClient.HttpClient
  /** `https://api.github.com` by default; tests replay their fixture from this origin. */
  readonly apiBase?: string | undefined
}

/**
 * The GitHub half of the forge seam: list and create pull requests with a token resolved from a `secret:ALIAS`
 * reference. The owner and repository come from the workspace own `origin`, so a caller cannot aim the token at another
 * repository; a redirect is not followed, so a response cannot forward the Authorization header.
 */
export const makeGitHubForge = (options: GitHubForgeOptions) => {
  const apiBase = options.apiBase ?? 'https://api.github.com'
  const repoPath = `/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}/pulls`

  const alias = pullRequestAlias(options.secret)

  /** The token itself, read from the secret store for one call. */
  const tokenOf = Effect.gen(function* () {
    const secrets = yield* Effect.serviceOption(Secrets)
    if (Option.isNone(secrets))
      return yield* Effect.fail(
        refused(
          'No secret store is loaded, so the GitHub token cannot be resolved.',
          'Enable the secrets plugin (`notre plugins enable secrets`), then retry.',
        ),
      )

    return yield* secrets.value
      .resolve(options.secret)
      .pipe(
        Effect.mapError(() =>
          refused(
            `The GitHub token ${options.secret} is not set.`,
            'Run `notre secrets set ' + alias + '`, or export that variable in the server environment.',
          ),
        ),
      )
  })

  const request = (input: {
    readonly method: 'GET' | 'POST' | 'PUT'
    readonly query?: string
    readonly body?: string
    readonly url?: string
    /** What a refused call means for this request; undefined leaves the status to the words below. */
    readonly refusal?: (status: number, body: string) => PullRequestRefused | undefined
  }) =>
    Effect.gen(function* () {
      const token = yield* tokenOf
      const url = input.url ?? `${apiBase}${repoPath}${input.query ?? ''}`
      const call = HttpClientRequest.make(input.method)(url).pipe(
        HttpClientRequest.bearerToken(token),
        HttpClientRequest.setHeaders({ accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' }),
      )
      const response = yield* options.client
        .execute(input.body === undefined ? call : call.pipe(HttpClientRequest.bodyText(input.body, 'application/json')))
        .pipe(
          // Refuse a redirect instead of following it: a 302 to another host would forward the Authorization header, and
          // the fixed origin is the only place this token may go.
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'error', credentials: 'omit' }),
          Effect.mapError(() => refused('GitHub could not be reached.', 'Check that this machine can reach api.github.com, then retry.')),
        )
      const status = response.status
      if (status >= 200 && status < 300)
        return yield* response.json.pipe(
          Effect.map(body => ({ json: body, headers: response.headers })),
          Effect.mapError(() => refused('GitHub answered with no readable JSON.', 'Retry once; a proxy may be rewriting the response.')),
        )
      const body = yield* response.text.pipe(Effect.orElseSucceed(() => ''))
      const limited = status === 429 || (status === 403 && response.headers['x-ratelimit-remaining'] === '0')
      if (limited) return yield* Effect.fail(refused('GitHub rate limit reached.', 'Wait for the rate limit to reset (at most an hour), then retry.'))
      const known = input.refusal?.(status, body)
      if (known !== undefined) return yield* Effect.fail(known)
      if (status === 422)
        return yield* Effect.fail(
          refused(
            `GitHub refused the pull request: ${detail(body)}`,
            input.method === 'POST' ? 'Push the branch first (`jj git push --bookmark <branch>`), then retry.' : 'Check the branch filter, then retry.',
          ),
        )
      if (status === 401 || status === 403)
        return yield* Effect.fail(
          refused(`GitHub refused the token (${status}).`, 'Give the token repository access: `notre secrets set ' + alias + '`, then retry.'),
        )
      if (status === 404)
        return yield* Effect.fail(
          new PullRequestRefused({
            message: `GitHub answered 404: ${detail(body)}`,
            hint: `Check the remote and that the token can see ${options.owner}/${options.repo}.`,
            reason: 'notFound',
          }),
        )
      return yield* Effect.fail(refused(`GitHub request failed (${status}: ${detail(body)}).`, 'Retry once; if it persists, check the GitHub status page.'))
    }).pipe(Effect.withSpan('pull request request', { attributes: { owner: options.owner, repo: options.repo, method: input.method } }))

  return {
    /** Pull requests of the repository, optionally only one branch ones. */
    list: (input: { readonly head?: string | undefined; readonly state?: 'open' | 'closed' | 'all' | undefined }) =>
      Effect.gen(function* () {
        const head = input.head === undefined ? '' : `&head=${encodeURIComponent(`${options.owner}:${input.head}`)}`
        const { json } = yield* request({ method: 'GET', query: `?state=${input.state ?? 'all'}&per_page=50${head}` })
        const rows = yield* decodePullRequests(json).pipe(
          Effect.mapError(() =>
            refused('GitHub answered a pull request this operation does not recognize.', 'Retry once; if it keeps happening the GitHub API changed.'),
          ),
        )

        return rows.map(convert)
      }),
    create: (input: { readonly title: string; readonly body: string; readonly head: string; readonly base: string }) =>
      Effect.gen(function* () {
        const { json } = yield* request({ method: 'POST', body: JSON.stringify({ title: input.title, body: input.body, head: input.head, base: input.base }) })
        const row = yield* Schema.decodeUnknownEffect(GitHubPullRequest)(json).pipe(
          Effect.mapError(() =>
            refused('GitHub answered a pull request this operation does not recognize.', 'Retry once; if it keeps happening the GitHub API changed.'),
          ),
        )

        return convert(row)
      }),
    /** Where a file of this repository is read with the token, for a picture its anonymous address refuses. */
    fileRequest: (file: RepositoryFile) =>
      Effect.map(tokenOf, (token): AuthorizedAddress => ({
        url: `${apiBase}/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}/contents/${file.path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(file.ref)}`,
        headers: { authorization: `Bearer ${Redacted.value(token)}`, accept: 'application/vnd.github.raw+json', 'x-github-api-version': '2022-11-28' },
      })),
    graphql: (query: string, variables: Schema.Json) =>
      Effect.gen(function* () {
        const { json } = yield* request({ method: 'POST', url: `${apiBase}/graphql`, body: JSON.stringify({ query, variables }) })

        return json
      }),
    /** Merges one pull request; `headCommit` makes GitHub refuse a branch that moved since it was looked at. */
    mergePullRequest: (input: { readonly number: number; readonly method: PullRequestMergeMethod; readonly headCommit?: string | undefined }) =>
      Effect.gen(function* () {
        const { json } = yield* request({
          method: 'PUT',
          url: `${apiBase}${repoPath}/${input.number}/merge`,
          body: JSON.stringify({ merge_method: input.method, ...(input.headCommit === undefined ? {} : { sha: input.headCommit }) }),
          refusal: (status, body) => {
            const why = ForgeAnswers.message(body)
            if (status === 405 || status === 422)
              return refused(`GitHub did not merge #${input.number}: ${why}`, 'Clear what GitHub names, or merge on its page, then refresh.')
            if (status === 409)
              return refused(`#${input.number} changed since you looked at it, so it was not merged.`, 'Refresh, look at the new commits, then merge again.')
            if (status === 403)
              return refused(
                `The GitHub token may not merge here: ${why}`,
                `Give the token write access to the repository's contents (the \`repo\` scope of a classic token), then \`notre secrets set ${alias} --replace\`.`,
              )
            return undefined
          },
        })
        const merged = yield* decodeMerged(json).pipe(Effect.mapError(() => unreadable('a merge')))

        return { mergeCommit: merged.sha ?? null }
      }),
    searchPullRequests: (input: { readonly query: string; readonly state: 'open' | 'closed' | 'all'; readonly limit: number }) =>
      Effect.gen(function* () {
        const filter = input.state === 'open' ? ' is:open' : input.state === 'closed' ? ' is:closed' : ''
        const q = `${input.query} repo:${options.owner}/${options.repo} is:pr${filter}`
        const { json } = yield* request({ method: 'GET', url: `${apiBase}/search/issues?q=${encodeURIComponent(q)}&per_page=${input.limit}` })
        const decoded = yield* decodeGitHubSearch(json).pipe(Effect.mapError(() => unreadable('a search result')))
        // GitHub ORs a `repo:` the person typed with ours: a hit from another repository would be shown under this one.
        const ownPullRequests = `/${options.owner}/${options.repo}/pull/`.toLowerCase()
        const own = decoded.items.filter(issue => issue.html_url.toLowerCase().includes(ownPullRequests))
        return yield* Effect.forEach(own, issue => {
          const updatedAt = Date.parse(issue.updated_at)
          if (Number.isNaN(updatedAt))
            return Effect.fail(refused('GitHub answered a search result with an unreadable time.', 'Retry once; if it keeps happening the GitHub API changed.'))
          const mergedAt = issue.pull_request?.merged_at ?? null
          return Effect.succeed({
            number: issue.number,
            title: issue.title,
            url: issue.html_url,
            state: mergedAt === null ? issue.state : ('merged' as const),
            author: issue.user?.login ?? null,
            updatedAt,
          })
        })
      }),
    /** One pull request as the code viewer's fetch reads it. */
    pullRequestCommits: (number: number): Effect.Effect<ForgePullRequest, PullRequestRefused> =>
      Effect.gen(function* () {
        const { json } = yield* request({ method: 'GET', url: `${apiBase}${repoPath}/${number}` })
        const pull = yield* decodePullRequestCommits(json).pipe(Effect.mapError(() => unreadable('a pull request')))
        const from = pull.head.repo?.full_name ?? null
        const crossRepository = from !== pull.base.repo.full_name

        return {
          number: pull.number,
          title: pull.title,
          url: pull.html_url,
          repositoryUrl: `${pull.html_url.replace(/\/pull\/\d+$/u, '')}.git`,
          state: pull.merged_at === null ? pull.state : ('merged' as const),
          author: pull.user?.login ?? 'ghost',
          crossRepository,
          fork: crossRepository ? from : null,
          headName: pull.head.ref,
          baseName: pull.base.ref,
          headCommit: pull.head.sha,
          baseCommit: pull.base.sha,
        }
      }),
    /** How git reads this repository's code with the token; undefined for a custom API origin, which does not say where its repositories are. */
    gitAccess:
      options.apiBase === undefined
        ? Effect.gen(function* () {
            const token = yield* tokenOf

            return forgeGitAccess({
              root: 'https://github.com',
              repository: `${options.owner}/${options.repo}`,
              user: 'x-access-token',
              token,
              hint: `Give the token read access to the repository's contents (the \`repo\` scope of a classic token), then \`notre secrets set ${alias} --replace\`.`,
            })
          })
        : undefined,
    pullRequestFiles: (input: { readonly number: number }) =>
      Effect.gen(function* () {
        const { json, headers } = yield* request({ method: 'GET', url: `${apiBase}${repoPath}/${input.number}/files?per_page=100` })
        const files = yield* decodeGitHubFiles(json).pipe(Effect.mapError(() => unreadable('changed files')))
        const link = headers['link'] ?? ''

        return {
          files: files.slice(0, 100).map(file => ({
            path: file.filename,
            status: file.status,
            additions: file.additions,
            deletions: file.deletions,
          })),
          capped: link.includes('rel="next"') || files.length > 100,
        }
      }),
  }
}
