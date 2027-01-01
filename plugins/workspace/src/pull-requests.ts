import { contribute, type Contribution } from '@notrecode/kernel/contribution'
import { GitRemote } from '@notrecode/runtime-contracts/git-remote'
import { Effect, Option } from 'effect'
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
 * The branch a workspace publishes: the single bookmark of its parent revision, or git's checked-out branch. Null when
 * there is none, several, or one per repository. It records nothing, so it never waits for the repository's lock. A
 * project's own checkout is read the same way, as a workspace of one repository at its folder.
 */
const branchOf = Effect.fn('workspace branch')(function* (
  deps: Pick<ForgeInspectionDependencies, 'jj' | 'git'>,
  workspace: Pick<Workspace, 'vcs' | 'path' | 'repos'>,
) {
  if (workspace.vcs === 'multi' || workspace.repos.length > 0) return null
  const cwd = workspace.path
  if (workspace.vcs !== 'jj') {
    const head = yield* deps.git.raw(['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd })
    return head.exitCode === 0 ? head.stdout.trim() : null
  }
  const bookmarks = yield* deps.jj.text(['bookmark', 'list', '-r', '@-', '-T', 'name ++ "\\n"'], { cwd, ignoreWorkingCopy: true })
  const names = [
    ...new Set(
      bookmarks
        .split('\n')
        .map(line => line.trim())
        .filter(name => name.length > 0),
    ),
  ]

  return names.length === 1 ? (names[0] ?? null) : null
})

const originOf = Effect.fn('workspace origin')(function* (deps: Pick<ForgeInspectionDependencies, 'jj' | 'git'>, workspace: Workspace) {
  const cwd = workspace.path
  if (workspace.vcs !== 'jj') {
    const config = yield* deps.git.raw(['config', '--get', 'remote.origin.url'], { cwd })
    return config.exitCode === 0 ? config.stdout.trim() : undefined
  }
  const remotes = yield* deps.jj.text(['git', 'remote', 'list'], { cwd, ignoreWorkingCopy: true })

  return GitRemote.originInJjList(remotes)
})

const cleanOf = (deps: ForgeInspectionDependencies, { path: cwd, vcs }: Workspace) =>
  vcs === 'jj'
    ? Effect.map(deps.jj.text(['log', '--no-graph', '-r', '@', '-T', 'empty'], { cwd }), empty => empty === 'true')
    : Effect.map(deps.git.text(['status', '--porcelain'], { cwd }), status => status.length === 0)

/**
 * Reads what a forge needs from the workspace itself: its own `origin`, its single current bookmark and whether the
 * working copy is empty. A multi-repository workspace has one branch per repository, so it reports `supported: false`
 * rather than picking one.
 */
const makeForgeInspection =
  (deps: ForgeInspectionDependencies) =>
  (thread: string): Effect.Effect<ForgeInspection, ForgeError> =>
    Effect.gen(function* () {
      const workspace = yield* deps.load(thread)
      yield* deps.requireDirectory(workspace)
      const unsupported = { supported: false, clean: false, owner: null, repo: null, branch: null, base: workspace.base }
      if (workspace.vcs === 'multi' || workspace.repos.length > 0) return unsupported
      const remote = yield* originOf(deps, workspace)
      const clean = yield* cleanOf(deps, workspace)
      const branch = yield* branchOf(deps, workspace)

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

/** One forge as the installation configures it: its own token reference and API origin, never shared with another forge. */
/** What a forge reads from a workspace: its single branch, and everything the pull request panel needs. */
export class ForgeReads {
  static readonly branch = branchOf
  static readonly inspection = makeForgeInspection
}

export interface ForgeSetting {
  /** A `secret:ALIAS` reference; `undefined` keeps this forge off. */
  readonly secret?: string | undefined
  readonly apiBase?: string | undefined
}

/** What the installation configures per forge. */
export interface ForgeSettings {
  readonly github?: ForgeSetting | undefined
  readonly gitlab?: ForgeSetting | undefined
}

const forgeNames = { github: 'GitHub', gitlab: 'GitLab' } satisfies Record<ForgeTarget['forge'], string>

/**
 * Which forge a workspace publishes to, and what it needs: GitHub from `<owner>/<repository>`, GitLab from one project
 * path (subgroups included). GitLab is picked by the remote host, because a self-hosted GitLab cannot be told from any
 * other host: `gitlab.com`, else `workspace.pullRequests.gitlab.apiBase` when the installation sets the API origin of its own
 * GitLab. Any other host is refused with that setting, never guessed.
 */
export type ForgeTarget =
  | { readonly forge: 'github'; readonly apiBase: string | undefined; readonly owner: string; readonly repo: string }
  | { readonly forge: 'gitlab'; readonly apiBase: string; readonly project: string }

/**
 * Which forge a remote publishes to. Pure and total over the URL: an installation that publishes to `github.com` or
 * `gitlab.com` needs no setting, and a self-hosted GitLab is the one the `workspace.pullRequests.gitlab.apiBase` origin names.
 */
export const ForgeSelection = {
  /** What a refusal says when a forge has no token reference: the forge's name and the one command that turns it on. */
  off: (forge: ForgeTarget['forge']) => ({
    name: forgeNames[forge],
    hint: `Turn it on with \`notre config set workspace.pullRequests.${forge}.secret secret:${forge.toUpperCase()}\` (the alias, never the token itself), then retry.`,
  }),
  /** The forge of one remote, or the refusal that names the setting when the host is neither public forge nor named. */
  of: (input: { readonly remote: string | undefined; readonly settings: ForgeSettings }): Effect.Effect<ForgeTarget, PullRequestRefused> =>
    Effect.suspend(() => {
      const remote = input.remote === undefined ? undefined : GitRemote.parse(input.remote)
      if (remote === undefined)
        return Effect.fail(
          refused(
            // The wording the pull request tests assert; the hint carries the GitLab case.
            'This workspace has no GitHub origin remote.',
            'Add one inside the workspace (`git remote add origin git@github.com:<owner>/<repo>.git`, or a GitLab one once `workspace.pullRequests.gitlab.apiBase` names that host), then retry.',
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
        return Effect.succeed<ForgeTarget>({ forge: 'github', apiBase: input.settings.github?.apiBase, owner, repo })
      }
      const gitlabBase = input.settings.gitlab?.apiBase
      if (remote.host === 'gitlab.com')
        return Effect.succeed<ForgeTarget>({ forge: 'gitlab', apiBase: gitlabBase ?? 'https://gitlab.com/api/v4', project: remote.path })
      const configured = gitlabBase === undefined || gitlabBase.length === 0 ? undefined : gitlabBase
      if (configured !== undefined) return Effect.succeed<ForgeTarget>({ forge: 'gitlab', apiBase: configured, project: remote.path })
      return Effect.fail(
        refused(
          `The origin host ${remote.host} is not a forge this installation publishes to.`,
          `Name that host GitLab API in the setting (\`notre config set workspace.pullRequests.gitlab.apiBase https://${remote.host}/api/v4\`), then retry: GitHub and gitlab.com need no setting.`,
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

/**
 * The first template the published revision carries, or `''` when it carries none. The paths it holds are listed first,
 * so "no template" is what the revision says and never what a failed read looks like: a template that cannot be read
 * whole refuses the pull request instead of publishing it without one.
 */
const templateOf = Effect.fn('pull request template read')(
  function* (input: {
    readonly deps: Pick<ForgeInspectionDependencies, 'jj' | 'git'>
    readonly workspace: Workspace
    readonly head: string
    readonly forge: ForgeTarget['forge']
  }) {
    const cwd = input.workspace.path
    const { jj, git } = input.deps
    const paths = templatePaths[input.forge]
    const revision = `"${input.head.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
    const isJj = input.workspace.vcs === 'jj'
    const listed = isJj
      ? yield* jj.text(['file', 'list', '-r', revision, ...paths.map(path => `root-file:"${path}"`)], { cwd, ignoreWorkingCopy: true })
      : yield* git.text(['ls-tree', '--name-only', '--full-tree', input.head, '--', ...paths], { cwd })
    const held = new Set(listed.split('\n'))
    for (const path of paths) {
      if (!held.has(path)) continue
      const content = isJj
        ? yield* jj.raw(['file', 'show', '-r', revision, `root-file:"${path}"`], { cwd, ignoreWorkingCopy: true })
        : yield* git.text(['show', `${input.head}:${path}`], { cwd, untrimmed: true })
      if (content.trim().length > 0) return content
    }

    return ''
  },
  Effect.mapError((error: JjCommandFailed | GitCommandFailed) =>
    refused(
      'The pull request template could not be read, so nothing was published.',
      `Pass the description yourself (\`--body <text>\`), then retry. ${error.hint}`,
    ),
  ),
)

/** What opening a pull request on one repository needs: its git and jj, the forge settings and the HTTP client. */
export interface PullRequestPublisherDependencies extends Pick<ForgeInspectionDependencies, 'jj' | 'git'> {
  /** The token reference and API origin of each forge; a forge without a token reference stays off. */
  readonly forges: ForgeSettings
  readonly http: HttpClient.HttpClient | undefined
}

export interface PullRequestDependencies extends ForgeInspectionDependencies, PullRequestPublisherDependencies {}

const publishingOff = (forge: ForgeTarget['forge']) => {
  const off = ForgeSelection.off(forge)
  return refused(`Pull request publishing is off: this installation configures no ${off.name} token reference.`, off.hint)
}

/**
 * The forge of one repository and the pull request it opens there. A thread's workspace and a project folder a thread
 * works in directly publish through the same code, so both refuse the same way and never open a second pull request for
 * one branch.
 */
export const makePullRequestPublisher = (deps: PullRequestPublisherDependencies) => {
  const secretOf = (forge: ForgeTarget['forge']) => {
    const secret = deps.forges[forge]?.secret
    return secret === undefined || secret.length === 0 ? undefined : secret
  }

  /** Whether any forge can publish at all: with none, the setting is the first step, whatever else is missing. */
  const anyForge = deps.http !== undefined && (secretOf('github') !== undefined || secretOf('gitlab') !== undefined)

  /** The forge a remote publishes to, or the refusal that names the setting turning it on. */
  const forgeOf = (remote: string | undefined) =>
    Effect.gen(function* () {
      const target = yield* ForgeSelection.of({ remote, settings: deps.forges })
      const secret = secretOf(target.forge)
      const http = deps.http
      if (secret === undefined || http === undefined) return yield* Effect.fail(publishingOff(target.forge))
      const forge: Forge =
        target.forge === 'github'
          ? makeGitHubForge({ owner: target.owner, repo: target.repo, secret, client: http, apiBase: target.apiBase })
          : makeGitLabForge({ project: target.project, secret, client: http, apiBase: target.apiBase })

      return { forge, target: target.forge }
    })

  /** Opens the pull request of `head` unless the branch already has an open one; the body defaults to the template. */
  const open = (input: {
    readonly forge: Forge
    readonly target: ForgeTarget['forge']
    readonly workspace: Workspace
    readonly head: string
    readonly base: string
    readonly title: string
    readonly body: string | undefined
  }) =>
    Effect.gen(function* () {
      const existing = yield* input.forge.list({ head: input.head, state: 'open' })
      const open = existing.find(pullRequest => pullRequest.state === 'open')
      if (open !== undefined)
        return yield* Effect.fail(
          refused(
            `This branch already has an open pull request (${open.url}).`,
            'Open it, or push more commits to it: this operation never opens a second pull request for one branch.',
          ),
        )
      const body = input.body ?? (yield* templateOf({ deps, workspace: input.workspace, head: input.head, forge: input.target }))
      return yield* input.forge.create({ title: input.title, body, head: input.head, base: input.base })
    })

  return { anyForge, originOf: (workspace: Workspace) => originOf(deps, workspace), forgeOf, open }
}

/**
 * `thread.pullRequest.open` and `thread.pullRequest.list` over the workspace own forge origin, GitHub or GitLab by host.
 * Off unless the installation names a token reference for that forge; every refusal names one next step, and nothing here pushes or
 * fetches.
 */
export const pullRequestContributions = (deps: PullRequestDependencies): ReadonlyArray<Contribution> => {
  const publisher = makePullRequestPublisher(deps)

  /** A workspace read failure as a refusal naming one next step. */
  const refusalOf = (thread: string) => (error: ForgeError) =>
    error._tag === 'WorkspaceNotFound'
      ? refused(`Thread ${thread} has no workspace to publish.`, 'Create one (`notre workspaces create <project>`), then retry.')
      : error._tag === 'WorkspaceMissingDirectory'
        ? refused(`The workspace folder of thread ${thread} is gone.`, 'Recreate it (`notre workspaces create <project>`), then retry.')
        : refused('The workspace could not be read.', 'Run `notre workspaces status` in the thread to see why, then retry.')

  const remoteOf = (thread: string, workspace: Workspace) =>
    Effect.gen(function* () {
      yield* deps.requireDirectory(workspace)
      if (workspace.vcs === 'multi' || workspace.repos.length > 0) return undefined
      return yield* originOf(deps, workspace)
    }).pipe(Effect.mapError(refusalOf(thread)))

  /** Listing needs only the origin. Leave the working copy untouched until publication. */
  const prepare = (thread: string, repository?: string, title?: string) =>
    Effect.gen(function* () {
      // With no token at all the setting is the first step, whatever the thread still misses: a workspace or an origin.
      if (!publisher.anyForge) {
        const target = yield* deps.load(thread).pipe(
          Effect.flatMap(workspace => remoteOf(thread, workspace)),
          Effect.flatMap(remote => ForgeSelection.of({ remote, settings: deps.forges })),
          // Only for the forge's name in the refusal: git that does not answer must not hold the refusal back.
          Effect.timeout('1 second'),
          Effect.option,
        )
        return yield* Effect.fail(publishingOff(Option.isSome(target) ? target.value.forge : 'github'))
      }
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
      const { forge, target } = yield* publisher.forgeOf(yield* remoteOf(thread, selected))

      return { forge, workspace: selected, target }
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
          const { forge, workspace, target } = yield* prepare(input.thread, input.repository, input.title)
          if (!(yield* cleanOf(deps, workspace).pipe(Effect.mapError(refusalOf(input.thread)))))
            return yield* Effect.fail(
              refused(
                'The workspace has uncommitted changes.',
                'Snapshot them first (`notre workspaces snapshot --message <text>`), then retry: a pull request publishes committed work only.',
              ),
            )
          const head = input.head ?? (yield* branchOf(deps, workspace).pipe(Effect.mapError(refusalOf(input.thread))))
          if (head === null)
            return yield* Effect.fail(
              refused('The workspace has no single current bookmark to publish.', 'Create one in the workspace (`jj bookmark create <name>`), then retry.'),
            )
          return yield* publisher.open({ forge, target, workspace, head, base: input.base ?? workspace.base, title: input.title, body: input.body })
        }).pipe(Effect.withSpan('pull request open', { attributes: { thread: input.thread } })),
    }),
  ]
}
