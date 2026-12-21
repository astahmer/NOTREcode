import { contribute, type Contribution } from '@notrecode/kernel/contribution'
import { Effect } from 'effect'
import type { HttpClient } from 'effect/http'
import type { GitCommandFailed, JjCommandFailed, Workspace, WorkspaceMissingDirectory, WorkspaceNotFound, WorkspaceStorageFailure } from './contracts.ts'
import { makeGitHubForge } from './github-forge.ts'
import { makeGitLabForge } from './gitlab-forge.ts'
import { PullRequestRefused, threadPullRequestList, threadPullRequestOpen, type PullRequestSummary } from './pull-request-contracts.ts'
import type { Git } from './git.ts'
import type { Jj } from './jj.ts'

/** What a workspace contributes to publishing: its branch, its forge origin (owner and repository), and whether it is safe to publish. */
export interface ForgeInspection {
  readonly supported: boolean
  readonly clean: boolean
  readonly owner: string | null
  readonly repo: string | null
  readonly branch: string | null
  readonly base: string
}

export type ForgeError = WorkspaceNotFound | WorkspaceMissingDirectory | WorkspaceStorageFailure | JjCommandFailed | GitCommandFailed

export interface ForgeInspectionDependencies {
  readonly load: (thread: string) => Effect.Effect<Workspace, ForgeError>
  readonly requireDirectory: (workspace: Workspace) => Effect.Effect<void, ForgeError>
  readonly jj: Jj
  readonly git: Git
}

const refused = (message: string, hint: string) => new PullRequestRefused({ message, hint })

const originPattern = /^(?:https:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/

/**
 * Reads what a forge needs from the workspace itself: its own `origin`, its single current bookmark and whether the
 * working copy is empty. A multi-repository workspace has one branch per repository, so it reports `supported: false`
 * rather than picking one.
 */
export const makeForgeInspection =
  (deps: ForgeInspectionDependencies) =>
  (thread: string): Effect.Effect<ForgeInspection, ForgeError> =>
    Effect.gen(function* () {
      const workspace = yield* deps.load(thread)
      yield* deps.requireDirectory(workspace)
      const unsupported = { supported: false, clean: false, owner: null, repo: null, branch: null, base: workspace.base }
      if (workspace.vcs === 'multi' || workspace.repos.length > 0) return unsupported
      const cwd = workspace.path
      let remote: string | undefined
      let branch: string | null = null
      let clean: boolean
      if (workspace.vcs === 'jj') {
        const remotes = yield* deps.jj.text(['git', 'remote', 'list'], { cwd, ignoreWorkingCopy: true })
        remote = remotes
          .split('\n')
          .find(line => line.startsWith('origin '))
          ?.slice('origin '.length)
          .trim()
        clean = (yield* deps.jj.text(['log', '--no-graph', '-r', '@', '-T', 'empty'], { cwd })) === 'true'
        const bookmarks = yield* deps.jj.text(['bookmark', 'list', '-r', '@-', '-T', 'name ++ "\\n"'], { cwd, ignoreWorkingCopy: true })
        const names = [
          ...new Set(
            bookmarks
              .split('\n')
              .map(line => line.trim())
              .filter(name => name.length > 0),
          ),
        ]
        branch = names.length === 1 ? (names[0] ?? null) : null
      } else {
        const config = yield* deps.git.raw(['config', '--get', 'remote.origin.url'], { cwd })
        remote = config.exitCode === 0 ? config.stdout.trim() : undefined
        clean = (yield* deps.git.text(['status', '--porcelain'], { cwd })).length === 0
        const head = yield* deps.git.raw(['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd })
        branch = head.exitCode === 0 ? head.stdout.trim() : null
      }

      const match = remote === undefined ? null : originPattern.exec(remote)
      return { supported: true, clean, owner: match?.[1] ?? null, repo: match?.[2] ?? null, branch, base: workspace.base } satisfies ForgeInspection
    })

/** A forge answers the same two calls, so the operations above never learn which host publishes the pull request. */
interface Forge {
  readonly list: (input: {
    readonly head?: string | undefined
    readonly state?: 'open' | 'closed' | 'all' | undefined
  }) => Effect.Effect<ReadonlyArray<PullRequestSummary>, PullRequestRefused>
  readonly create: (input: {
    readonly title: string
    readonly body: string
    readonly head: string
    readonly base: string
  }) => Effect.Effect<PullRequestSummary, PullRequestRefused>
}

/**
 * Which forge a workspace publishes to, and what it needs: GitHub from `<owner>/<repository>`, GitLab from one project
 * path (subgroups included). GitLab is picked by the remote host, because a self-hosted GitLab cannot be told from any
 * other host: `gitlab.com`, else `workspace.pullRequests.apiBase` when the installation sets the API origin of its own
 * GitLab. Any other host is refused with that setting, never guessed.
 */
export type ForgeTarget =
  | { readonly forge: 'github'; readonly apiBase: string | undefined; readonly owner: string; readonly repo: string }
  | { readonly forge: 'gitlab'; readonly apiBase: string; readonly project: string }

/** The host and project path of a remote URL, in every form jj and git accept: scp-like, `ssh://` and `https://`. */
const parseRemote = (url: string): { readonly host: string; readonly path: string } | undefined => {
  const rest = url.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//iu, '')
  const match = /^(?:[^@/]+@)?([^:/]+)(?::\d+)?[:/](.+)$/u.exec(rest)
  const host = match?.[1]?.toLowerCase() ?? ''
  const path = (match?.[2] ?? '')
    .replace(/^\/+/u, '')
    .replace(/\.git$/u, '')
    .replace(/\/+$/u, '')
  return host.length > 0 && path.length > 0 ? { host, path } : undefined
}

/**
 * Which forge a remote publishes to. Pure and total over the URL: an installation that publishes to `github.com` or
 * `gitlab.com` needs no setting, and a self-hosted GitLab is the one the `workspace.pullRequests.apiBase` origin names.
 */
export const ForgeSelection = {
  /** The forge of one remote, or the refusal that names the setting when the host is neither public forge nor named. */
  of: (input: { readonly remote: string | undefined; readonly apiBase: string | undefined }): Effect.Effect<ForgeTarget, PullRequestRefused> =>
    Effect.suspend(() => {
      const remote = input.remote === undefined ? undefined : parseRemote(input.remote)
      if (remote === undefined)
        return Effect.fail(
          refused(
            // The wording the pull request tests assert; the hint carries the GitLab case.
            'This workspace has no GitHub origin remote.',
            'Add one inside the workspace (`git remote add origin git@github.com:<owner>/<repo>.git`, or a GitLab one once `workspace.pullRequests.apiBase` names that host), then retry.',
          ),
        )
      if (remote.host === 'github.com') {
        const [owner, repo, ...deeper] = remote.path.split('/')
        if (owner === undefined || repo === undefined || owner.length === 0 || repo.length === 0 || deeper.length > 0)
          return Effect.fail(
            refused(
              `This workspace GitHub origin names no single <owner>/<repository> (${remote.path}).`,
              'Point origin at one repository (`git remote set-url origin git@github.com:<owner>/<repo>.git`), then retry.',
            ),
          )
        return Effect.succeed<ForgeTarget>({ forge: 'github', apiBase: input.apiBase, owner, repo })
      }
      if (remote.host === 'gitlab.com')
        return Effect.succeed<ForgeTarget>({ forge: 'gitlab', apiBase: input.apiBase ?? 'https://gitlab.com/api/v4', project: remote.path })
      const configured = input.apiBase === undefined || input.apiBase.length === 0 ? undefined : input.apiBase
      if (configured !== undefined) return Effect.succeed<ForgeTarget>({ forge: 'gitlab', apiBase: configured, project: remote.path })
      return Effect.fail(
        refused(
          `The origin host ${remote.host} is not a forge this installation publishes to.`,
          `Name that host GitLab API in the setting (\`notre config set workspace.pullRequests.apiBase https://${remote.host}/api/v4\`), then retry: GitHub and gitlab.com need no setting.`,
        ),
      )
    }),
}

/**
 * Where each forge reads a repository's default pull request template, in its own lookup order. Their APIs never apply
 * it, so a pull request opened without a body starts from it here, as the forge's web form would.
 */
const templatePaths = {
  github: [
    '.github/pull_request_template.md',
    '.github/PULL_REQUEST_TEMPLATE.md',
    'pull_request_template.md',
    'PULL_REQUEST_TEMPLATE.md',
    'docs/pull_request_template.md',
    'docs/PULL_REQUEST_TEMPLATE.md',
  ],
  gitlab: ['.gitlab/merge_request_templates/Default.md'],
} satisfies Record<ForgeTarget['forge'], ReadonlyArray<string>>

/** The first template the published revision carries, or `''`: a missing file is the common case, not a failure. */
const templateOf = Effect.fn('pull request template read')(function* (input: {
  readonly deps: ForgeInspectionDependencies
  readonly workspace: Workspace
  readonly head: string
  readonly forge: ForgeTarget['forge']
}) {
  const cwd = input.workspace.path
  const revision = `"${input.head.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
  for (const path of templatePaths[input.forge]) {
    const content =
      input.workspace.vcs === 'jj'
        ? yield* input.deps.jj.raw(['file', 'show', '-r', revision, path], { cwd, ignoreWorkingCopy: true }).pipe(Effect.orElseSucceed(() => ''))
        : yield* input.deps.git.raw(['show', `${input.head}:${path}`], { cwd, untrimmed: true }).pipe(
            Effect.map(result => (result.exitCode === 0 ? result.stdout : '')),
            Effect.orElseSucceed(() => ''),
          )
    if (content.trim().length > 0) return content
  }

  return ''
})

export interface PullRequestDependencies extends ForgeInspectionDependencies {
  /** The installation `secret:ALIAS` reference; `undefined` keeps publishing off. */
  readonly secret: string | undefined
  readonly http: HttpClient.HttpClient | undefined
  /** Default `https://api.github.com`; a recorded fixture supplies its own transport. */
  readonly apiBase: string | undefined
}

/**
 * `thread.pullRequest.open` and `thread.pullRequest.list` over the workspace own forge origin, GitHub or GitLab by host.
 * Off unless the installation names a token reference; every refusal names one next step, and nothing here pushes or
 * fetches.
 */
export const pullRequestContributions = (deps: PullRequestDependencies): ReadonlyArray<Contribution> => {
  const configured = deps.secret !== undefined && deps.secret.length > 0 && deps.http !== undefined
  const http = deps.http

  const off = refused(
    'Pull request publishing is off: this installation configures no forge token reference.',
    'Turn it on with `notre config set workspace.pullRequests.secret secret:GITHUB` (the alias, never the token itself), then retry.',
  )

  /** A workspace read failure as a refusal naming one next step. */
  const refusalOf = (thread: string) => (error: ForgeError) =>
    error._tag === 'WorkspaceNotFound'
      ? refused(`Thread ${thread} has no workspace to publish.`, 'Create one (`notre workspaces create <project>`), then retry.')
      : error._tag === 'WorkspaceMissingDirectory'
        ? refused(`The workspace directory of thread ${thread} is gone.`, 'Recreate it (`notre workspaces create <project>`), then retry.')
        : refused('The workspace could not be read.', 'Run `notre workspaces status` in the thread to see why, then retry.')

  /** The workspace inspection, with its own errors turned into refusals that name one next step. */
  const inspectOf = (thread: string, workspace: Workspace) =>
    makeForgeInspection({ ...deps, load: () => Effect.succeed(workspace) })(thread).pipe(Effect.mapError(refusalOf(thread)))

  /**
   * The workspace own `origin`, the one read the forge selection needs and the only place a host is learned from: a
   * remote URL stays inside this module and never reaches an operation output. A multi-repository workspace has one
   * origin per member; `prepare` selects the member before calling this.
   */
  const remoteOf = (thread: string, workspace: Workspace) =>
    Effect.gen(function* () {
      yield* deps.requireDirectory(workspace)
      if (workspace.vcs === 'multi' || workspace.repos.length > 0) return undefined
      const cwd = workspace.path
      if (workspace.vcs !== 'jj') {
        const config = yield* deps.git.raw(['config', '--get', 'remote.origin.url'], { cwd })
        return config.exitCode === 0 ? config.stdout.trim() : undefined
      }
      const remotes = yield* deps.jj.text(['git', 'remote', 'list'], { cwd })

      return remotes
        .split('\n')
        .find(line => line.startsWith('origin '))
        ?.slice('origin '.length)
        .trim()
    }).pipe(Effect.mapError(refusalOf(thread)))

  /** The workspace as the forge sees it: configured, single-repository, with a forge origin and a branch. */
  const prepare = (thread: string, repository?: string, title?: string) =>
    Effect.gen(function* () {
      if (!configured || http === undefined) return yield* Effect.fail(off)
      const workspace = yield* deps.load(thread).pipe(Effect.mapError(refusalOf(thread)))
      const multi = workspace.vcs === 'multi' || workspace.repos.length > 0
      const member = repository === undefined ? undefined : workspace.repos.find(repo => repo.name === repository)
      if ((multi && member === undefined) || (!multi && repository !== undefined)) {
        const members = workspace.repos.map(repo => repo.name).join(', ')
        const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
        const retry = `notre workspaces pr open ${quote(thread)} --repository ${quote(workspace.repos[0]?.name ?? '<member>')} --title ${quote(title ?? '<title>')} --confirm`
        return yield* Effect.fail(
          refused(
            multi ? `This thread workspace spans several repositories: ${members}.` : 'This workspace has no member repositories.',
            multi ? `Retry with a member: ${retry}` : 'Retry without --repository.',
          ),
        )
      }
      const selected = member === undefined ? workspace : { ...workspace, path: member.path, vcs: member.vcs, base: member.base, repos: [] }
      const inspection = yield* inspectOf(thread, selected)
      const target = yield* ForgeSelection.of({ remote: yield* remoteOf(thread, selected), apiBase: deps.apiBase })

      const forge: Forge =
        target.forge === 'github'
          ? makeGitHubForge({
              owner: target.owner,
              repo: target.repo,
              secret: deps.secret ?? '',
              client: http,
              apiBase: target.apiBase,
            })
          : makeGitLabForge({ project: target.project, secret: deps.secret ?? '', client: http, apiBase: target.apiBase })
      return { inspection, forge, workspace: selected, target: target.forge }
    })

  return [
    contribute(threadPullRequestList).impl({
      name: 'github',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const { forge } = yield* prepare(input.thread)
          const pullRequests = yield* forge.list({ head: input.head, state: input.state })

          return { pullRequests }
        }).pipe(Effect.withSpan('pull request list', { attributes: { thread: input.thread } })),
    }),

    contribute(threadPullRequestOpen).impl({
      name: 'github',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const { inspection, forge, workspace, target } = yield* prepare(input.thread, input.repository, input.title)
          if (!inspection.clean)
            return yield* Effect.fail(
              refused(
                'The workspace has uncommitted changes.',
                'Snapshot them first (`notre workspaces snapshot --message <text>`), then retry: a pull request publishes committed work only.',
              ),
            )
          const head = input.head ?? inspection.branch
          if (head === null)
            return yield* Effect.fail(
              refused('The workspace has no single current bookmark to publish.', 'Create one in the workspace (`jj bookmark create <name>`), then retry.'),
            )
          const base = input.base ?? inspection.base
          const existing = yield* forge.list({ head, state: 'open' })
          const open = existing.find(pullRequest => pullRequest.state === 'open')
          if (open !== undefined)
            return yield* Effect.fail(
              refused(
                `This branch already has an open pull request (${open.url}).`,
                'Open it, or push more commits to it: this operation never opens a second pull request for one branch.',
              ),
            )
          const body = input.body ?? (yield* templateOf({ deps, workspace, head, forge: target }))
          return yield* forge.create({ title: input.title, body, head, base })
        }).pipe(Effect.withSpan('pull request open', { attributes: { thread: input.thread } })),
    }),
  ]
}
