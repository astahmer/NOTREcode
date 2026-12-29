import { type GithubCliFailed, makeGithubGh, withoutCredentials } from '@notrecode/host/github-cli'
import { contribute } from '@notrecode/kernel/contribution'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { GitCommandFailed, vcsLog } from '@notrecode/workspace/contracts'
import { type ForgePullRequest, makePullRequestFetch, type PullRequestFetchDependencies, type PullRequestForge } from '@notrecode/workspace/pull-request-fetch'
import {
  PullRequestForgeFailed,
  type PullRequestListItem,
  type PullRequestListState,
  PullRequestNotFound,
  type PullRequestRefs,
  vcsPullRequestList,
  vcsPullRequestRefs,
} from '@notrecode/workspace/vcs-source-contracts'
import { Cache, Clock, Effect, Exit, Schema } from 'effect'

/**
 * Slice 5 of the code viewer (research/code-viewer-2026-12-20.md, plans/work/code-viewer.md): `vcs.pullRequest.refs`
 * for GitHub remotes. The pull request's metadata comes from the official `gh` CLI through the backlog tracker's runner
 * (golden rule 7, one runner for every GitHub call); the workspace plugin's fetch brings the commits, keeps the ledger
 * and sweeps the refs. Every other remote goes on to the workspace plugin's own answer. `vcs.pullRequest.list` answers the
 * owner's Pull requests page through the same runner.
 */

/** The fields `gh pr view --json` is asked for; `headRepositoryOwner` names a fork's owner, `headRepository` only its name. */
const ghFields = 'number,title,url,state,author,isCrossRepository,headRefName,baseRefName,headRefOid,baseRefOid,headRepository,headRepositoryOwner'

const GhPullRequest = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  url: Schema.String,
  state: Schema.String,
  author: Schema.NullOr(Schema.Struct({ login: Schema.String })),
  isCrossRepository: Schema.Boolean,
  headRefName: Schema.String,
  baseRefName: Schema.String,
  headRefOid: Schema.String,
  baseRefOid: Schema.String,
  headRepository: Schema.NullOr(Schema.Struct({ name: Schema.String })),
  headRepositoryOwner: Schema.NullOr(Schema.Struct({ login: Schema.String })),
})
type GhPullRequest = typeof GhPullRequest.Type
const decodeGhPullRequest = Schema.decodeUnknownEffect(Schema.fromJsonString(GhPullRequest))

/** `OPEN`, `CLOSED` and `MERGED` as gh prints them; anything else reads as closed, which only makes the refs sweepable. */
const stateOf = (state: string): PullRequestRefs['state'] => {
  const upper = state.toUpperCase()
  return upper === 'OPEN' ? 'open' : upper === 'MERGED' ? 'merged' : 'closed'
}

/** The fields `gh pr list --json` is asked for: what one row shows, so a list costs GitHub one small query. */
const ghListFields = 'number,title,url,state,isDraft,author,headRefName,reviewDecision,updatedAt'

/** How many pull requests one list holds; gh is asked for one more, which says whether there are others. */
const listLimit = 50

/** An answer this young is given again: two panels, a remount and a quick Refresh cost GitHub one read. */
const listKeptFor = '30 seconds'

const GhPullRequestRow = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  url: Schema.String,
  state: Schema.String,
  isDraft: Schema.Boolean,
  author: Schema.NullOr(Schema.Struct({ login: Schema.String })),
  headRefName: Schema.String,
  /** `APPROVED`, `CHANGES_REQUESTED`, `REVIEW_REQUIRED`, or empty when no review is asked for. */
  reviewDecision: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
})
type GhPullRequestRow = typeof GhPullRequestRow.Type
const decodeGhPullRequestRows = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(GhPullRequestRow)))

const reviewOf = (decision: string | null): PullRequestListItem['review'] => {
  if (decision === 'APPROVED') return 'approved'
  if (decision === 'CHANGES_REQUESTED') return 'changes-requested'
  return decision === 'REVIEW_REQUIRED' ? 'review-required' : null
}

const toListItem = (row: GhPullRequestRow): PullRequestListItem => ({
  number: row.number,
  title: row.title,
  url: row.url,
  state: stateOf(row.state),
  draft: row.isDraft,
  author: row.author?.login ?? 'ghost',
  headName: row.headRefName,
  review: reviewOf(row.reviewDecision),
  updatedAt: Date.parse(row.updatedAt) || 0,
})

const ghListArgs = (state: PullRequestListState, repo: string): ReadonlyArray<string> => [
  'pr',
  'list',
  '--repo',
  repo,
  '--state',
  state,
  '--limit',
  String(listLimit + 1),
  '--json',
  ghListFields,
]

/** The fork's `owner/name` when the head lives in another repository and the forge still names it. */
const forkOf = (pull: GhPullRequest): string | null =>
  pull.isCrossRepository && pull.headRepository !== null && pull.headRepositoryOwner !== null
    ? `${pull.headRepositoryOwner.login}/${pull.headRepository.name}`
    : null

/** gh's answer as the workspace plugin's fetch takes it. */
const toForgePullRequest = (pull: GhPullRequest): ForgePullRequest => ({
  number: pull.number,
  title: pull.title,
  url: pull.url,
  repositoryUrl: pull.url.replace(/\/pull\/\d+$/u, '.git'),
  state: stateOf(pull.state),
  author: pull.author?.login ?? 'ghost',
  crossRepository: pull.isCrossRepository,
  fork: forkOf(pull),
  headName: pull.headRefName,
  baseName: pull.baseRefName,
  headCommit: pull.headRefOid,
  baseCommit: pull.baseRefOid,
})

/** A GitHub repository a remote URL names: `git@host:o/n.git`, `ssh://git@host/o/n`, `https://host/o/n.git`. */
export interface GithubRepository {
  readonly host: string
  readonly owner: string
  readonly name: string
}

const parseGithubRemote = (url: string): GithubRepository | undefined => {
  const trimmed = url.trim()
  const match = /^(?:[a-z+]+:\/\/)?(?:[^@/\s]+@)?(?<host>[^:/\s]+)(?::\d+)?[:/](?<owner>[^/\s]+)\/(?<name>[^/\s]+?)(?:\.git)?\/?$/iu.exec(trimmed)
  const groups = match?.groups
  if (groups === undefined) return undefined
  const host = groups['host']?.toLowerCase() ?? ''
  const owner = groups['owner'] ?? ''
  const name = groups['name'] ?? ''
  // gh speaks to github.com and GitHub Enterprise hosts only; a GitLab or a local path is not a forge it can read.
  if (!host.includes('github') || owner === '' || name === '') return undefined
  return { host, owner, name }
}

/** The `--repo` argument gh takes: `owner/name` on github.com, `host/owner/name` on an Enterprise host. */
const repoArgument = (repository: GithubRepository) =>
  repository.host === 'github.com' ? `${repository.owner}/${repository.name}` : `${repository.host}/${repository.owner}/${repository.name}`

const ghViewArgs = (number: number, repository: GithubRepository): ReadonlyArray<string> => [
  'pr',
  'view',
  String(number),
  '--repo',
  repoArgument(repository),
  '--json',
  ghFields,
]

/** Why a list could not be read, with the one next step in its hint. */
const ghListFailure = (repo: string, failure: GithubCliFailed): PullRequestForgeFailed =>
  forgeFailure(repo, failure.message, { again: 'press Retry', command: `gh pr list --repo ${repo}` })

/** A failure of gh that is about the forge, not one pull request, with the one next step in its hint. */
const forgeFailure = (repo: string, text: string, next: { readonly again: string; readonly command: string }): PullRequestForgeFailed => {
  if (/could not start/iu.test(text))
    return new PullRequestForgeFailed({ message: text, hint: 'Install the GitHub CLI (https://cli.github.com), then run `gh auth login`.' })
  if (/gh auth login|not logged in|authenticat|http 401|bad credentials/iu.test(text))
    return new PullRequestForgeFailed({
      message: `The GitHub CLI is not signed in, so ${repo} cannot be read.`,
      hint: `Run \`gh auth login\` on the computer that runs NOTREcode, then ${next.again}.`,
      command: 'gh auth login',
    })
  if (/rate limit/iu.test(text))
    return new PullRequestForgeFailed({
      message: `GitHub refused the request: ${text}`,
      hint: `Wait for the rate limit to reset (\`gh api rate_limit\` says when), then ${next.again}.`,
    })
  if (/could not resolve to a repository/iu.test(text))
    return new PullRequestForgeFailed({
      message: `GitHub has no repository ${repo}, or this login cannot see it: ${text}`,
      hint: `Check the remote's URL (\`git remote -v\`) and \`gh auth status\`, or pass the remote that points at ${repo}'s upstream (\`--remote upstream\`).`,
    })
  if (/did not finish|error connecting|timeout|dial tcp|no such host/iu.test(text))
    return new PullRequestForgeFailed({
      message: `GitHub did not answer: ${text}`,
      hint: `Check the network and \`gh auth status\`, then ${next.again}.`,
    })
  return new PullRequestForgeFailed({ message: text, hint: `Run \`${next.command}\` in a terminal to see what GitHub says.` })
}

/** A `gh pr view` failure as the typed error a caller acts on, with the one next command in its hint. */
const ghFailure = (number: number, repo: string, failure: GithubCliFailed): PullRequestNotFound | PullRequestForgeFailed => {
  const text = failure.message
  if (/could not resolve to a pullrequest|no pull requests? found|pull request not found/iu.test(text))
    return new PullRequestNotFound({
      number,
      message: `${repo} has no pull request #${number}, or this GitHub login cannot see it.`,
      hint: `List the open ones with \`gh pr list --repo ${repo}\`; a private repository needs \`gh auth status\` to show a login with access.`,
    })
  return forgeFailure(repo, text, { again: 'open the pull request again', command: `gh pr view ${number} --repo ${repo}` })
}

/** The pure half of the pull request reads on GitHub: gh's answers, its arguments and the error mapping. */
export class GithubPullRequest {
  static readonly decode = decodeGhPullRequest
  static readonly forkOf = forkOf
  static readonly toForgePullRequest = toForgePullRequest
  static readonly parseGithubRemote = parseGithubRemote
  static readonly ghViewArgs = ghViewArgs
  static readonly ghFailure = ghFailure
  static readonly ghListArgs = ghListArgs
  static readonly ghListFailure = ghListFailure
  static readonly toListItem = toListItem
}

export interface PullRequestRefsDeps extends PullRequestFetchDependencies {
  readonly gh: Effect.Success<ReturnType<typeof makeGithubGh>>
  /** `command` and `args` of the plugin's `gh` (a fake in tests). */
  readonly source: { readonly command?: string | undefined; readonly args?: ReadonlyArray<string> | undefined }
}

export const pullRequestRefsContributions = Effect.fn('github pull-request contributions')(function* (deps: PullRequestRefsDeps) {
  const pullRequestFetch = makePullRequestFetch(deps)
  const gh = (args: ReadonlyArray<string>) => deps.gh({ command: deps.source.command ?? 'gh', prefix: deps.source.args ?? [], args })

  const view = (number: number, repository: GithubRepository) =>
    gh(ghViewArgs(number, repository)).pipe(
      Effect.mapError(failure => ghFailure(number, repoArgument(repository), failure)),
      Effect.flatMap(text =>
        decodeGhPullRequest(text).pipe(
          Effect.mapError(
            error =>
              new PullRequestForgeFailed({
                message: `gh pr view answered something this plugin cannot read: ${error.message.slice(0, 300)}`,
                hint: 'Update the GitHub CLI (`gh --version` must be 2.20 or newer), then open the pull request again.',
              }),
          ),
        ),
      ),
    )

  const locate = (input: { readonly root?: string | undefined; readonly thread?: string | undefined }) =>
    Effect.flatMap(Kernel, kernel =>
      kernel.invoke(vcsLog, {
        ...(input.root === undefined ? {} : { root: input.root }),
        ...(input.thread === undefined ? {} : { thread: input.thread }),
        revset: '@',
        limit: 1,
      }),
    ).pipe(
      Effect.catchTag('VcsUnsupported', error =>
        Effect.fail(new GitCommandFailed({ command: 'vcs.log', exitCode: -1, stderr: error.message, hint: error.hint })),
      ),
    )

  /** One read of the forge's list; keyed by repository and state, so every reader of one page shares it. */
  const lists = yield* Cache.makeWith(
    (key: string) =>
      Effect.gen(function* () {
        const [state, repo] = key.startsWith('closed ') ? (['closed', key.slice(7)] as const) : (['open', key.slice(5)] as const)
        const args = ghListArgs(state, repo)
        const text = yield* gh(args).pipe(Effect.mapError(failure => ghListFailure(repo, failure)))
        const rows = yield* decodeGhPullRequestRows(text).pipe(
          Effect.mapError(
            error =>
              new PullRequestForgeFailed({
                message: `gh pr list answered something this plugin cannot read: ${error.message.slice(0, 300)}`,
                hint: 'Update the GitHub CLI (`gh --version` must be 2.20 or newer), then press Retry.',
              }),
          ),
        )

        return {
          repository: repo,
          pullRequests: rows.slice(0, listLimit).map(toListItem),
          truncated: rows.length > listLimit,
          readAt: yield* Clock.currentTimeMillis,
        }
      }),
    // A failure is never kept: the person signs in and presses Retry.
    { capacity: 64, timeToLive: exit => (Exit.isSuccess(exit) ? listKeptFor : 0) },
  )

  const listRun = Effect.fn('github pull-request list')(function* (input: typeof vcsPullRequestList.input.Type) {
    const located = yield* locate(input)
    const target = yield* pullRequestFetch.targetOf(located, input.remote)
    const repository = parseGithubRemote(target.url)
    if (repository === undefined)
      return yield* new PullRequestForgeFailed({
        message: `The remote ${target.remote} (${withoutCredentials(target.url.trim())}) is not a GitHub repository.`,
        hint: `Pass the remote that points at GitHub (\`git remote -v\` lists them), or add it: \`git remote add upstream https://github.com/<owner>/<name>.git\`.`,
      })

    return yield* Cache.get(lists, `${input.state ?? 'open'} ${repoArgument(repository)}`)
  })

  return [
    whenLoaded(contribute(vcsPullRequestList).impl({ name: 'github', strength: 'normal', run: listRun })),
    whenLoaded(
      contribute(vcsPullRequestRefs).around({
        name: 'github',
        band: 'policy',
        wrap: next => input =>
          Effect.gen(function* () {
            const located = yield* locate(input)
            const target = yield* pullRequestFetch.targetOf(located, input.remote)
            const repository = parseGithubRemote(target.url)
            if (repository === undefined) return yield* next(input)
            const forge: PullRequestForge = {
              name: 'GitHub',
              headRef: number => `refs/pull/${number}/head`,
              read: number => Effect.map(view(number, repository), toForgePullRequest),
              access: undefined,
            }

            return yield* pullRequestFetch.fetch({ target, forge, number: input.number, thread: input.thread })
          }),
      }),
    ),
  ]
})
