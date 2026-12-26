import type { TrackerFailure, TrackerSource } from '@notrecode/backlog/contracts'
import { type makeGithubGh, withoutCredentials } from '@notrecode/backlog/trackers/github'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { type Leftover, leftoverFailure, LeftoverOwner, leftoversReap, leftoversScan, type Outcome } from '@notrecode/leftovers/contracts'
import { GitCommandFailed, vcsLog } from '@notrecode/workspace/contracts'
import type { Git, GitResult } from '@notrecode/workspace/git'
import {
  PullRequestForgeFailed,
  type PullRequestListItem,
  type PullRequestListState,
  PullRequestNotFound,
  type PullRequestRefs,
  PullRequestUnfetchable,
  vcsPullRequestList,
  vcsPullRequestRefs,
} from '@notrecode/workspace/vcs-source-contracts'
import { Cache, Clock, Effect, Exit, type FileSystem, Option, type Path, Schema, type Semaphore } from 'effect'

/**
 * Slice 5 of the code viewer (research/code-viewer-2026-12-20.md, plans/work/code-viewer.md): `vcs.pullRequest.refs`
 * for GitHub. The pull request's metadata comes from the official `gh` CLI through the backlog tracker's runner (golden
 * rule 7, one runner for every GitHub call); its head and base are fetched with plain git into `refs/pr/<n>/head` and
 * `refs/pr/<n>/base`, a namespace no branch, bookmark or jj import touches. Every fetch is recorded in a ledger under
 * the installation's home, and the `pull-request-ref` leftover kind lists and deletes the refs of a closed, merged or
 * stale pull request (golden rule 13).
 */

/** The leftover kind this plugin answers `leftovers.scan` and `leftovers.reap` for. */
export const pullRequestRefKind = 'pull-request-ref'

/** The fields `gh pr view --json` is asked for; `headRepositoryOwner` names a fork's owner, `headRepository` only its name. */
const ghFields = 'number,title,url,state,author,isCrossRepository,headRefName,baseRefName,headRefOid,baseRefOid,headRepository,headRepositoryOwner'

export const GhPullRequest = Schema.Struct({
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
export type GhPullRequest = typeof GhPullRequest.Type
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

const refsOf = (number: number) => ({ head: `refs/pr/${number}/head`, base: `refs/pr/${number}/base` })

/** The refspecs one fetch takes: the forge's read-only `refs/pull/<n>/head`, and the base branch's tip. */
const refspecsOf = (number: number, baseName: string): ReadonlyArray<string> => {
  const refs = refsOf(number)
  return [`+refs/pull/${number}/head:${refs.head}`, `+refs/heads/${baseName}:${refs.base}`]
}

const toPullRequestRefs = (pull: GhPullRequest, commits: { readonly head: string; readonly base: string; readonly mergeBase: string }): PullRequestRefs => {
  const refs = refsOf(pull.number)
  return {
    number: pull.number,
    title: pull.title,
    url: pull.url,
    state: stateOf(pull.state),
    author: pull.author?.login ?? 'ghost',
    crossRepository: pull.isCrossRepository,
    headRef: refs.head,
    baseRef: refs.base,
    headCommitId: commits.head,
    baseCommitId: commits.base,
    mergeBaseCommitId: commits.mergeBase,
    headName: pull.headRefName,
    baseName: pull.baseRefName,
  }
}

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
const ghListFailure = (repo: string, failure: TrackerFailure): PullRequestForgeFailed =>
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
const ghFailure = (number: number, repo: string, failure: TrackerFailure): PullRequestNotFound | PullRequestForgeFailed => {
  const text = failure.message
  if (/could not resolve to a pullrequest|no pull requests? found|pull request not found/iu.test(text))
    return new PullRequestNotFound({
      number,
      message: `${repo} has no pull request #${number}, or this GitHub login cannot see it.`,
      hint: `List the open ones with \`gh pr list --repo ${repo}\`; a private repository needs \`gh auth status\` to show a login with access.`,
    })
  return forgeFailure(repo, text, { again: 'open the pull request again', command: `gh pr view ${number} --repo ${repo}` })
}

/** A failed `git fetch` of the pull request's refs as the typed error a caller acts on. */
const fetchFailure = (number: number, pull: GhPullRequest, remote: string, command: string, answer: GitResult): PullRequestUnfetchable | GitCommandFailed => {
  const fork = forkOf(pull)
  if (new RegExp(`couldn't find remote ref refs/pull/${number}/head`, 'iu').test(answer.stderr))
    return new PullRequestUnfetchable({
      number,
      repository: fork,
      message:
        fork === null
          ? `${remote} does not serve refs/pull/${number}/head: the remote is not the pull request's repository, or it refuses pull request refs.`
          : `${remote} does not serve refs/pull/${number}/head: its fork ${fork} may be deleted or private.`,
      hint:
        fork === null
          ? `Pass the remote that points at the repository the pull request was opened on (\`--remote upstream\`), or add it: \`git remote add upstream ${pull.url.replace(/\/pull\/\d+$/u, '.git')}\`.`
          : `Add the fork and fetch its branch by hand: \`git remote add ${fork.split('/')[0] ?? 'fork'} https://github.com/${fork}.git\`, then \`git fetch ${fork.split('/')[0] ?? 'fork'} ${pull.headRefName}\`.`,
    })
  return new GitCommandFailed({
    command,
    exitCode: answer.exitCode,
    stderr: answer.stderr,
    hint: `Run \`git fetch ${remote}\` in a terminal: the remote must be reachable and readable with this machine's git credentials.`,
  })
}

/** One fetched pull request in the ledger: which repository holds its refs, who asked, and what the forge last said. */
const LedgerEntry = Schema.Struct({
  gitDir: Schema.String,
  root: Schema.String,
  number: Schema.Int,
  remote: Schema.String,
  state: Schema.Literals(['open', 'closed', 'merged']),
  fetchedAt: Schema.Int,
  owner: LeftoverOwner,
})
type LedgerEntry = typeof LedgerEntry.Type
const Ledger = Schema.fromJsonString(Schema.Array(LedgerEntry))
const decodeLedger = Schema.decodeUnknownOption(Ledger)
const encodeLedger = Schema.encodeEffect(Ledger)

const leftoverIdOf = (entry: { readonly gitDir: string; readonly number: number }) => `${pullRequestRefKind}:${entry.gitDir}#${entry.number}`

const dayMillis = 86_400_000

/**
 * Whether a fetched pull request's refs are a leftover: the forge last called it closed or merged, or nobody fetched it
 * again for `olderThanDays` (an open pull request a person stopped reading). `leftovers.list` judges the owner.
 */
const isLeftover = (entry: { readonly state: string; readonly fetchedAt: number }, now: number, olderThanDays: number) =>
  entry.state !== 'open' || entry.fetchedAt <= now - olderThanDays * dayMillis

/** The pure half of `vcs.pullRequest.refs` on GitHub: gh's answer, the refspecs, the error mapping and the sweep rule. */
export class GithubPullRequest {
  static readonly decode = decodeGhPullRequest
  static readonly stateOf = stateOf
  static readonly forkOf = forkOf
  static readonly refsOf = refsOf
  static readonly refspecsOf = refspecsOf
  static readonly toPullRequestRefs = toPullRequestRefs
  static readonly parseGithubRemote = parseGithubRemote
  static readonly repoArgument = repoArgument
  static readonly ghViewArgs = ghViewArgs
  static readonly ghFailure = ghFailure
  static readonly ghListArgs = ghListArgs
  static readonly ghListFailure = ghListFailure
  static readonly toListItem = toListItem
  static readonly fetchFailure = fetchFailure
  static readonly leftoverIdOf = leftoverIdOf
  static readonly isLeftover = isLeftover
}

export interface PullRequestRefsDeps {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  /** The workspace plugin's git runner, built with this plugin's timeout and no terminal prompt. */
  readonly git: Git
  readonly gh: Effect.Success<ReturnType<typeof makeGithubGh>>
  /** `command` and `args` of the plugin's `gh` (a fake in tests). */
  readonly source: Pick<TrackerSource, 'command' | 'args'>
  /** `<home>/github/pull-request-refs.json` keeps the ledger; undefined records nothing (no home known). */
  readonly ledgerFile: string | undefined
  readonly ledgerLock: Semaphore.Semaphore
}

export const pullRequestRefsContributions = Effect.fn('github pull-request contributions')(function* (deps: PullRequestRefsDeps) {
  const { fs, path } = deps
  const ghSource: TrackerSource = { id: 'github-pull-request', kind: 'github', ...deps.source }

  /** Runs git in `cwd`, against a git directory when one is named, and keeps its exit code. */
  const run = (args: ReadonlyArray<string>, cwd: string) =>
    deps.git.answer(args, { cwd }).pipe(Effect.map(answer => ({ answer: { ...answer, stderr: answer.stderr.trim() }, command: deps.git.commandLine(args) })))
  const git = (gitDir: string, args: ReadonlyArray<string>) => run([`--git-dir=${gitDir}`, ...args], gitDir)

  /** git's stdout, or a `GitCommandFailed` naming the command. */
  const gitText = (gitDir: string, args: ReadonlyArray<string>, hint: string) =>
    Effect.flatMap(git(gitDir, args), ({ answer, command }) =>
      answer.exitCode === 0
        ? Effect.succeed(answer.stdout)
        : Effect.fail(new GitCommandFailed({ command, exitCode: answer.exitCode, stderr: answer.stderr, hint })),
    )

  /** The git directory refs are written to: the common dir of a git checkout, jj's backing store (colocated or not). */
  const gitDirOf = Effect.fn('github pull-request git-dir')(function* (root: string, vcs: 'jj' | 'git') {
    if (vcs === 'jj') {
      const pointer = yield* fs.readFileString(path.join(root, '.jj', 'repo')).pipe(Effect.option)
      const repoDir = Option.isSome(pointer) ? path.resolve(root, '.jj', pointer.value.trim()) : path.join(root, '.jj', 'repo')
      const target = yield* fs.readFileString(path.join(repoDir, 'store', 'git_target')).pipe(Effect.option)
      if (Option.isSome(target)) return path.resolve(repoDir, 'store', target.value.trim())
      return yield* new GitCommandFailed({
        command: `read ${path.join(repoDir, 'store', 'git_target')}`,
        exitCode: -1,
        stderr: 'this jj repository has no git backend',
        hint: 'Pull requests are read through git: re-create the repository with `jj git init --colocate`, or open it from a git clone.',
      })
    }
    const { answer, command } = yield* run(['rev-parse', '--path-format=absolute', '--git-common-dir'], root)
    if (answer.exitCode !== 0)
      return yield* new GitCommandFailed({
        command,
        exitCode: answer.exitCode,
        stderr: answer.stderr,
        hint: `Check that ${root} is a git checkout (\`git -C ${root} status\`).`,
      })

    return answer.stdout
  })

  /** The remote to fetch from: the one named, else `origin`, else the only remote; and the GitHub repository it names. */
  const remoteOf = Effect.fn('github pull-request remote')(function* (gitDir: string, named: string | undefined) {
    const listed = (yield* gitText(gitDir, ['remote'], 'Check the repository with `git remote -v`.')).split('\n').filter(line => line.length > 0)
    const remote = named ?? (listed.includes('origin') ? 'origin' : listed.length === 1 ? listed[0] : undefined)
    if (remote === undefined || !listed.includes(remote))
      return yield* new PullRequestForgeFailed({
        message:
          remote !== undefined
            ? `This repository has no remote ${remote}.`
            : listed.length === 0
              ? 'This repository has no remote, so it has no pull requests to fetch.'
              : `This repository has several remotes and no origin: ${listed.join(', ')}.`,
        hint:
          listed.length === 0
            ? 'Add the GitHub repository: `git remote add origin https://github.com/<owner>/<name>.git`.'
            : `Pass the remote the pull request was opened on: \`--remote ${listed[0] ?? 'origin'}\`.`,
      })
    // The configured URL, not `git remote get-url`, which expands `insteadOf`: the URL a person wrote names the forge.
    const url = yield* gitText(gitDir, ['config', '--get', `remote.${remote}.url`], `Check the remote with \`git remote get-url ${remote}\`.`)
    const repository = parseGithubRemote(url)
    if (repository === undefined)
      return yield* new PullRequestForgeFailed({
        message: `The remote ${remote} (${withoutCredentials(url.trim())}) is not a GitHub repository.`,
        hint: `Pass the remote that points at GitHub (\`git remote -v\` lists them), or add it: \`git remote add upstream https://github.com/<owner>/<name>.git\`.`,
      })

    return { remote, repository }
  })

  const view = (number: number, repository: GithubRepository) =>
    deps.gh(ghSource, ghViewArgs(number, repository)).pipe(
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

  /** The commit a ref names, or undefined. */
  const commitOf = (gitDir: string, ref: string) =>
    git(gitDir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).pipe(
      Effect.map(({ answer }) => (answer.exitCode === 0 && answer.stdout.length > 0 ? answer.stdout : undefined)),
    )

  /** Fetches the head and the base branch; a deleted base branch falls back to the base commit the forge reported. */
  const fetch = Effect.fn('github pull-request fetch refs')(function* (gitDir: string, remote: string, pull: GhPullRequest) {
    const number = pull.number
    const refs = refsOf(number)
    const specs = refspecsOf(number, pull.baseRefName)
    const base = ['-c', 'fetch.recurseSubmodules=false', 'fetch', '--no-tags', '--no-write-fetch-head', '--quiet', remote]
    const both = yield* git(gitDir, [...base, ...specs])
    if (both.answer.exitCode === 0) return
    if (!new RegExp(`couldn't find remote ref refs/heads/`, 'iu').test(both.answer.stderr))
      return yield* fetchFailure(number, pull, remote, both.command, both.answer)
    const head = yield* git(gitDir, [...base, specs[0] ?? ''])
    if (head.answer.exitCode !== 0) return yield* fetchFailure(number, pull, remote, head.command, head.answer)
    if ((yield* commitOf(gitDir, pull.baseRefOid)) === undefined)
      return yield* new PullRequestUnfetchable({
        number,
        repository: forkOf(pull),
        message: `The base branch ${pull.baseRefName} is gone from ${remote}, and its last commit ${pull.baseRefOid.slice(0, 12)} is not in this repository.`,
        hint: `Fetch the commit the pull request was based on (\`git fetch ${remote}\`), or read the pull request on GitHub: ${pull.url}`,
      })
    yield* gitText(gitDir, ['update-ref', refs.base, pull.baseRefOid], 'Check that the repository is writable (`git update-ref`).')
  })

  /** Ledger read-modify-write, one at a time inside this process; a ledger that does not decode reads as empty. */
  const noEntries: ReadonlyArray<LedgerEntry> = []
  const editLedger = (change: (entries: ReadonlyArray<LedgerEntry>) => ReadonlyArray<LedgerEntry>) =>
    deps.ledgerLock.withPermits(1)(
      Effect.gen(function* () {
        const file = deps.ledgerFile
        if (file === undefined) return noEntries
        const text = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => '[]'))
        const before = Option.getOrElse(decodeLedger(text), () => noEntries)
        const after = change(before)
        if (after !== before) {
          yield* fs.makeDirectory(path.dirname(file), { recursive: true })
          const temporary = `${file}.tmp`
          yield* fs.writeFileString(temporary, yield* encodeLedger(after))
          yield* fs.rename(temporary, file)
        }

        return after
      }),
    )

  const record = (entry: LedgerEntry) =>
    editLedger(entries => [...entries.filter(other => !(other.gitDir === entry.gitDir && other.number === entry.number)), entry]).pipe(
      // The refs are fetched either way; a ledger that cannot be written only leaves them to `git update-ref -d` by hand.
      Effect.catch(error => Effect.logWarning('github pull-request ledger write failed', error)),
      Effect.asVoid,
    )

  /** The repository an input names: its folder, else its thread's, else the installation's. */
  const locate = Effect.fn('github pull-request locate')(function* (input: { readonly root?: string | undefined; readonly thread?: string | undefined }) {
    const kernel = yield* Kernel

    return yield* kernel
      .invoke(vcsLog, {
        ...(input.root === undefined ? {} : { root: input.root }),
        ...(input.thread === undefined ? {} : { thread: input.thread }),
        revset: '@',
        limit: 1,
      })
      .pipe(
        Effect.catchTag('VcsUnsupported', error =>
          Effect.fail(new GitCommandFailed({ command: 'vcs.log', exitCode: -1, stderr: error.message, hint: error.hint })),
        ),
      )
  })

  /** One read of the forge's list; keyed by repository and state, so every reader of one page shares it. */
  const lists = yield* Cache.makeWith(
    (key: string) =>
      Effect.gen(function* () {
        const [state, repo] = key.startsWith('closed ') ? (['closed', key.slice(7)] as const) : (['open', key.slice(5)] as const)
        const args = ghListArgs(state, repo)
        const text = yield* deps.gh(ghSource, args).pipe(Effect.mapError(failure => ghListFailure(repo, failure)))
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
    const { repository } = yield* remoteOf(yield* gitDirOf(located.root, located.vcs), input.remote)

    return yield* Cache.get(lists, `${input.state ?? 'open'} ${repoArgument(repository)}`)
  })

  const refsRun = Effect.fn('github pull-request fetch')(function* (input: typeof vcsPullRequestRefs.input.Type) {
    const invocation = yield* CurrentInvocation
    const located = yield* locate(input)
    const gitDir = yield* gitDirOf(located.root, located.vcs)
    const { remote, repository } = yield* remoteOf(gitDir, input.remote)
    const refs = refsOf(input.number)

    let pull = yield* view(input.number, repository)
    yield* fetch(gitDir, remote, pull)
    let head = yield* commitOf(gitDir, refs.head)
    let attempts = 1
    if (head !== pull.headRefOid) {
      // A push between the forge's answer and the fetch: ask again once, then refuse rather than show another head.
      attempts = 2
      pull = yield* view(input.number, repository)
      yield* fetch(gitDir, remote, pull)
      head = yield* commitOf(gitDir, refs.head)
    }
    if (head === undefined || head !== pull.headRefOid)
      return yield* new PullRequestUnfetchable({
        number: input.number,
        repository: forkOf(pull),
        message: `${remote} served ${refs.head} at ${(head ?? 'nothing').slice(0, 12)}, but GitHub reports the head at ${pull.headRefOid.slice(0, 12)}.`,
        hint: `Wait for GitHub to finish processing the last push, then open the pull request again; \`git fetch ${remote} +refs/pull/${input.number}/head:${refs.head}\` shows what the remote serves.`,
      })
    const base = yield* commitOf(gitDir, refs.base)
    if (base === undefined)
      return yield* new GitCommandFailed({
        command: `git rev-parse ${refs.base}`,
        exitCode: 1,
        stderr: `${refs.base} is missing after the fetch`,
        hint: `Run \`git fetch ${remote} ${pull.baseRefName}\` in a terminal to see what the remote serves.`,
      })
    const mergeBase = yield* gitText(
      gitDir,
      ['merge-base', refs.base, refs.head],
      `The head shares no history with ${pull.baseRefName}: read the pull request on GitHub (${pull.url}).`,
    )

    const now = yield* Clock.currentTimeMillis
    const participant = invocation.participant
    yield* record({
      gitDir,
      root: located.root,
      number: input.number,
      remote,
      state: stateOf(pull.state),
      fetchedAt: now,
      owner: {
        thread: input.thread ?? invocation.scope.thread ?? null,
        by: { id: participant.id, kind: participant.kind },
        test: false,
        pid: null,
        since: now,
      },
    })
    yield* Effect.annotateCurrentSpan({ number: input.number, attempts, refs: 2, crossRepository: pull.isCrossRepository })

    return { root: located.root, vcs: located.vcs, pullRequest: toPullRequestRefs(pull, { head, base, mergeBase }) }
  })

  /** The ledger's entries that are leftovers under the criteria, as `leftovers.list` rows. */
  const scan = (criteria: { readonly olderThanDays: number; readonly project: string | null; readonly thread?: string | null | undefined }) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const entries = yield* editLedger(entries => entries)
      const only = criteria.thread ?? null
      const due = entries.filter(
        entry =>
          (only === null ? isLeftover(entry, now, criteria.olderThanDays) : entry.owner?.thread === only) &&
          (criteria.project === null || entry.root === criteria.project || entry.root.startsWith(`${criteria.project}/`)),
      )
      return yield* Effect.forEach(
        due,
        entry =>
          Effect.gen(function* () {
            const gone = !(yield* fs.exists(entry.gitDir).pipe(Effect.orElseSucceed(() => false)))
            const refs = refsOf(entry.number)
            const reason =
              entry.state === 'open' ? (only === null ? `not read for ${criteria.olderThanDays} days` : 'still open on GitHub') : `${entry.state} on GitHub`
            const row: Leftover = {
              id: leftoverIdOf(entry),
              kind: pullRequestRefKind,
              title: `pull request #${entry.number} refs in ${path.basename(entry.root)}`,
              detail: gone
                ? `its repository at ${entry.root} is gone; removing forgets the record`
                : `${reason}; removing deletes ${refs.head} and ${refs.base} (branches, bookmarks and the working copy are untouched)`,
              since: entry.fetchedAt,
              removable: true,
              blocker: null,
              owner: entry.owner,
              ownerGone: false,
              project: entry.root,
              path: null,
              gone,
            }

            return row
          }),
        { concurrency: 4 },
      )
    }).pipe(Effect.withSpan('leftovers scan pull-request refs'), Effect.mapError(leftoverFailure))

  /** Deletes the refs of the ids a fresh scan still lists, then drops their ledger rows; everything else is reported. */
  const reap = (input: {
    readonly ids: ReadonlyArray<string>
    readonly olderThanDays: number
    readonly project: string | null
    readonly thread?: string | null | undefined
  }) =>
    Effect.gen(function* () {
      const fresh = yield* scan(input)
      const listed = new Set(fresh.map(row => row.id))
      const entries = yield* editLedger(entries => entries)
      const outcomes = yield* Effect.forEach(input.ids, id =>
        Effect.gen(function* () {
          const entry = entries.find(candidate => leftoverIdOf(candidate) === id)
          if (entry === undefined || !listed.has(id))
            return { id, removed: false, message: 'Not a pull request ref this installation lists any more: run leftovers.list again.' } satisfies Outcome
          if (yield* fs.exists(entry.gitDir).pipe(Effect.orElseSucceed(() => false))) {
            const refs = refsOf(entry.number)
            for (const ref of [refs.head, refs.base]) {
              const { answer, command } = yield* git(entry.gitDir, ['update-ref', '-d', ref])
              // A ref someone already deleted is the state removal wants; any other refusal keeps the record.
              if (answer.exitCode !== 0 && (yield* commitOf(entry.gitDir, ref)) !== undefined)
                return { id, removed: false, message: `${command} failed: ${answer.stderr}. Check that the repository is writable.` } satisfies Outcome
            }
          }

          return { id, removed: true, message: `deleted the refs of pull request #${entry.number}` } satisfies Outcome
        }),
      )
      const removed = new Set(outcomes.flatMap(outcome => (outcome.removed ? [outcome.id] : [])))
      if (removed.size > 0) yield* editLedger(entries => entries.filter(entry => !removed.has(leftoverIdOf(entry))))

      return outcomes
    }).pipe(Effect.withSpan('leftovers reap pull-request refs', { attributes: { ids: input.ids.length } }), Effect.mapError(leftoverFailure))

  return [
    whenLoaded(contribute(vcsPullRequestRefs).impl({ name: 'github', strength: 'normal', run: refsRun })),
    whenLoaded(contribute(vcsPullRequestList).impl({ name: 'github', strength: 'normal', run: listRun })),
    whenLoaded(contribute(leftoversScan).impl({ name: 'github-pull-request-refs', match: { keys: [pullRequestRefKind] }, run: scan })),
    whenLoaded(contribute(leftoversReap).impl({ name: 'github-pull-request-refs', match: { keys: [pullRequestRefKind] }, run: reap })),
  ]
})
