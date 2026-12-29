import { contribute, type Contribution } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import type { Exposure } from '@notrecode/runtime-contracts/exposure'
import { projectsList } from '@notrecode/threads/projects'
import { Clock, Effect, Exit, FileSystem, Path, Schema, Semaphore } from 'effect'
import type { HttpClient } from 'effect/http'
import type { Git } from './git.ts'
import type { Jj } from './jj.ts'
import { makeGitHubForge } from './github-forge.ts'
import { makeGitLabForge } from './gitlab-forge.ts'
import { makeKnownAnswer } from './known-answer.ts'
import { readLastFetch } from './last-fetch.ts'
import { PullRequestRefused, pullRequestAlias } from './pull-request-contracts.ts'
import { type PullRequestImage, PullRequestImages } from './pull-request-image.ts'
import { jjGitDir, originRemote, pullRequestRoot } from './pull-request-root.ts'
import { ForgeSelection, type ForgeSettings } from './pull-requests.ts'
import {
  type PullRequestCheck,
  type PullRequestCheckState,
  type PullRequestFile,
  type PullRequestFilter,
  type PullRequestMerge,
  type PullRequestMergeMethod,
  type PullRequestRow,
  type PullRequestSearchHit,
  vcsLastFetch,
  vcsPullRequestGet,
  vcsPullRequestImage,
  vcsPullRequestMerge,
  vcsPullRequestOverview,
  vcsPullRequestSearch,
} from './repository-pull-request-contracts.ts'

const enableThreadsCommand = ['notre', 'plugins', 'enable', 'threads'].join(' ')

export interface RepositoryPullRequestDependencies {
  readonly jj: Jj
  readonly git: Git
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  /** The token reference and API origin of each forge; a forge without a token reference stays off. */
  readonly forges: ForgeSettings
  readonly http: HttpClient.HttpClient | undefined
}

interface RepositoryForge {
  readonly list: (state: PullRequestFilter) => Effect.Effect<ReadonlyArray<PullRequestRow>, PullRequestRefused>
  readonly get: (number: number) => Effect.Effect<
    {
      readonly row: PullRequestRow
      readonly body: string
      readonly files: ReadonlyArray<PullRequestFile>
      readonly filesCapped: boolean
      readonly checks: ReadonlyArray<PullRequestCheck>
      readonly merge: PullRequestMerge | null
    },
    PullRequestRefused
  >
  readonly merge: (input: {
    readonly number: number
    readonly method: PullRequestMergeMethod
    readonly headCommit?: string | undefined
  }) => Effect.Effect<{ readonly mergeCommit: string | null }, PullRequestRefused>
  /** One picture of a description, by the address the description writes. */
  readonly image: (address: string) => Effect.Effect<PullRequestImage, PullRequestRefused>
  readonly search: (input: {
    readonly query: string
    readonly state: PullRequestFilter
    readonly limit: number
  }) => Effect.Effect<ReadonlyArray<PullRequestSearchHit>, PullRequestRefused>
}

const failingConclusions = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE'])

const unrecognized = (forge: 'GitHub' | 'GitLab', what: string) =>
  new PullRequestRefused({
    message: `${forge} answered ${what} this operation does not recognize.`,
    hint: 'Retry once; if it keeps happening the forge API changed.',
  })

const parseTime = (value: string, what: string): Effect.Effect<number, PullRequestRefused> => {
  const ms = Date.parse(value)
  return Number.isNaN(ms)
    ? Effect.fail(
        new PullRequestRefused({
          message: `GitHub answered a pull request with an unreadable ${what} time.`,
          hint: 'Retry once; if it keeps happening the GitHub API changed.',
        }),
      )
    : Effect.succeed(ms)
}

const optionalTime = (value: string | null | undefined, what: string): Effect.Effect<number | null, PullRequestRefused> =>
  value === undefined || value === null ? Effect.succeed(null) : parseTime(value, what)

const GitHubCheckContext = Schema.Struct({
  __typename: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  status: Schema.optionalKey(Schema.NullOr(Schema.String)),
  conclusion: Schema.optionalKey(Schema.NullOr(Schema.String)),
  startedAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  completedAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  detailsUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
  context: Schema.optionalKey(Schema.NullOr(Schema.String)),
  state: Schema.optionalKey(Schema.NullOr(Schema.String)),
  targetUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
  createdAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
type GitHubCheckContext = typeof GitHubCheckContext.Type

const GitHubRollup = Schema.Struct({
  state: Schema.optionalKey(Schema.NullOr(Schema.String)),
  contexts: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        nodes: Schema.Array(GitHubCheckContext),
      }),
    ),
  ),
})
type GitHubRollup = typeof GitHubRollup.Type

const GitHubPullRequestNode = Schema.Struct({
  number: Schema.Int.check(Schema.isGreaterThan(0)),
  title: Schema.String,
  url: Schema.String,
  state: Schema.Literals(['OPEN', 'CLOSED', 'MERGED']),
  isDraft: Schema.Boolean,
  author: Schema.optionalKey(Schema.NullOr(Schema.Struct({ login: Schema.String }))),
  headRefName: Schema.String,
  baseRefName: Schema.String,
  headRefOid: Schema.String,
  mergeCommit: Schema.optionalKey(Schema.NullOr(Schema.Struct({ oid: Schema.String }))),
  additions: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  deletions: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  statusCheckRollup: Schema.optionalKey(Schema.NullOr(GitHubRollup)),
  reviewDecision: Schema.optionalKey(Schema.NullOr(Schema.String)),
  updatedAt: Schema.String,
  mergedAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
type GitHubPullRequestNode = typeof GitHubPullRequestNode.Type

const GitHubPullRequestDetail = Schema.Struct({
  ...GitHubPullRequestNode.fields,
  body: Schema.String,
  mergeable: Schema.optionalKey(Schema.NullOr(Schema.String)),
  mergeStateStatus: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
type GitHubPullRequestDetail = typeof GitHubPullRequestDetail.Type

/** What the repository lets this token's account do, and how it lets pull requests be merged. */
const GitHubMergeRules = Schema.Struct({
  viewerPermission: Schema.optionalKey(Schema.NullOr(Schema.String)),
  viewerDefaultMergeMethod: Schema.optionalKey(Schema.NullOr(Schema.String)),
  mergeCommitAllowed: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  squashMergeAllowed: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  rebaseMergeAllowed: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
})
type GitHubMergeRules = typeof GitHubMergeRules.Type

const GitHubListData = Schema.Struct({
  repository: Schema.NullOr(Schema.Struct({ pullRequests: Schema.Struct({ nodes: Schema.Array(GitHubPullRequestNode) }) })),
})
const GitHubGetData = Schema.Struct({
  repository: Schema.NullOr(Schema.Struct({ ...GitHubMergeRules.fields, pullRequest: Schema.NullOr(GitHubPullRequestDetail) })),
})
const GraphQLEnvelope = Schema.Struct({
  data: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
  errors: Schema.optionalKey(Schema.Array(Schema.Struct({ message: Schema.String }))),
})
const decodeGraphQLEnvelope = Schema.decodeUnknownEffect(GraphQLEnvelope)
const decodeListData = Schema.decodeUnknownEffect(GitHubListData)
const decodeGetData = Schema.decodeUnknownEffect(GitHubGetData)

const githubNodeFields = `
  number
  title
  url
  state
  isDraft
  author { login }
  headRefName
  baseRefName
  headRefOid
  mergeCommit { oid }
  additions
  deletions
  statusCheckRollup {
    state
    contexts(first: 50) {
      nodes {
        __typename
        ... on CheckRun { name status conclusion startedAt completedAt detailsUrl }
        ... on StatusContext { context state targetUrl createdAt }
      }
    }
  }
  reviewDecision
  updatedAt
  mergedAt`

const githubListQuery = `query PullRequestList($owner: String!, $repo: String!, $states: [PullRequestState!]!) {
  repository(owner: $owner, name: $repo) {
    pullRequests(first: 50, states: $states, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes {${githubNodeFields}
      }
    }
  }
}`

const githubGetQuery = `query PullRequestDetail($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    viewerPermission
    viewerDefaultMergeMethod
    mergeCommitAllowed
    squashMergeAllowed
    rebaseMergeAllowed
    pullRequest(number: $number) {${githubNodeFields}
      body
      mergeable
      mergeStateStatus
    }
  }
}`

const githubStates = (state: PullRequestFilter): ReadonlyArray<'OPEN' | 'CLOSED' | 'MERGED'> =>
  state === 'open' ? ['OPEN'] : state === 'closed' ? ['CLOSED', 'MERGED'] : ['OPEN', 'CLOSED', 'MERGED']

const isFailingContext = (context: GitHubCheckContext): boolean => {
  if (context.name !== undefined && context.name !== null)
    return context.conclusion !== undefined && context.conclusion !== null && failingConclusions.has(context.conclusion)
  if (context.context !== undefined && context.context !== null) return context.state === 'FAILURE' || context.state === 'ERROR'
  return false
}

type RollupSummary = { readonly checks: PullRequestRow['checks']; readonly failingChecks: ReadonlyArray<string> }

const rollupState = (state: string | null): PullRequestRow['checks'] => {
  switch (state) {
    case 'SUCCESS':
      return 'passing'
    case 'FAILURE':
    case 'ERROR':
      return 'failing'
    case 'PENDING':
    case 'EXPECTED':
      return 'pending'
    default:
      return 'unknown'
  }
}

const rollupSummary = (rollup: GitHubRollup | null | undefined, hasErrors: boolean): RollupSummary => {
  if (rollup === undefined || rollup === null) return { checks: hasErrors ? 'unknown' : 'none', failingChecks: [] }
  const failingChecks = (rollup.contexts?.nodes ?? [])
    .filter(isFailingContext)
    .map(context => context.name ?? context.context ?? '')
    .filter(name => name.length > 0)

  return { checks: rollupState(rollup.state ?? null), failingChecks }
}

const rowOfNode = Effect.fn('github pull request row')(function* (node: GitHubPullRequestNode, hasErrors: boolean) {
  const updatedAt = yield* parseTime(node.updatedAt, 'updated')
  const mergedAt = yield* optionalTime(node.mergedAt, 'merged')
  const summary = rollupSummary(node.statusCheckRollup, hasErrors)

  return {
    number: node.number,
    title: node.title,
    url: node.url,
    state: node.state === 'OPEN' ? 'open' : node.state === 'CLOSED' ? 'closed' : 'merged',
    draft: node.isDraft,
    author: node.author?.login ?? null,
    head: node.headRefName,
    base: node.baseRefName,
    headCommit: node.headRefOid,
    mergeCommit: node.mergeCommit?.oid ?? null,
    additions: node.additions ?? null,
    deletions: node.deletions ?? null,
    checks: summary.checks,
    failingChecks: summary.failingChecks,
    reviewDecision: node.reviewDecision ?? null,
    updatedAt,
    mergedAt,
  } satisfies PullRequestRow
})

const contextState = (context: GitHubCheckContext): PullRequestCheckState => {
  if (context.name !== undefined && context.name !== null) {
    if (context.status !== undefined && context.status !== null && context.status !== 'COMPLETED') return 'pending'
    const conclusion = context.conclusion ?? null
    if (conclusion === 'SUCCESS' || conclusion === 'NEUTRAL' || conclusion === 'SKIPPED') return 'passing'
    if (conclusion !== null && failingConclusions.has(conclusion)) return 'failing'
    return 'unknown'
  }
  const state = context.state ?? null
  if (state === 'SUCCESS') return 'passing'
  if (state === 'FAILURE' || state === 'ERROR') return 'failing'
  if (state === 'PENDING' || state === 'EXPECTED') return 'pending'
  return 'unknown'
}

const checkOf = Effect.fn('github pull request check')(function* (context: GitHubCheckContext) {
  const startedAt = yield* optionalTime(context.startedAt ?? context.createdAt ?? null, 'check start')
  const completedAt = yield* optionalTime(context.completedAt ?? null, 'check completion')

  return {
    name: context.name ?? context.context ?? '',
    state: contextState(context),
    startedAt,
    completedAt,
    url: context.detailsUrl ?? context.targetUrl ?? null,
  } satisfies PullRequestCheck
})

/** What a base branch's rules still miss, as far as the pull request itself shows it. */
const missingRule = (row: PullRequestRow): string => {
  if (row.reviewDecision === 'REVIEW_REQUIRED') return `${row.base} needs an approving review first.`
  if (row.reviewDecision === 'CHANGES_REQUESTED') return 'A reviewer asked for changes: answer them first.'
  if (row.checks === 'failing') return `${row.base} needs its required checks to pass first.`
  if (row.checks === 'pending') return `${row.base} waits for its required checks to finish.`
  return `The rules of ${row.base} are not met yet: its GitHub page names what is missing.`
}

const githubMergeState = (node: GitHubPullRequestDetail, rules: GitHubMergeRules, row: PullRequestRow): Pick<PullRequestMerge, 'state' | 'reason'> => {
  const blocked = (reason: string) => ({ state: 'blocked' as const, reason })
  const permission = rules.viewerPermission ?? null
  if (permission !== null && !['ADMIN', 'MAINTAIN', 'WRITE'].includes(permission))
    return blocked('The account of this token may not merge here: ask someone with write access, or use their token.')
  if (node.isDraft) return blocked('It is still a draft: mark it ready for review on GitHub first.')
  if (node.mergeable === 'CONFLICTING' || node.mergeStateStatus === 'DIRTY')
    return blocked(`It conflicts with ${row.base}: rebase or merge ${row.base} into ${row.head}, push, then come back.`)
  switch (node.mergeStateStatus ?? null) {
    case 'CLEAN':
    case 'HAS_HOOKS':
    case 'UNSTABLE':
      return { state: 'ready', reason: null }
    case 'BEHIND':
      return blocked(`It is behind ${row.base}: update ${row.head} with it, push, then come back.`)
    case 'BLOCKED':
      return blocked(missingRule(row))
    case 'UNKNOWN':
      return { state: 'checking', reason: null }
    default:
      return { state: 'unknown', reason: null }
  }
}

/** The methods the repository did not turn off, the one GitHub would offer this account first. */
const githubMergeMethods = (rules: GitHubMergeRules): ReadonlyArray<PullRequestMergeMethod> => {
  const allowed: ReadonlyArray<PullRequestMergeMethod> = [
    ...(rules.mergeCommitAllowed === false ? [] : (['merge'] as const)),
    ...(rules.squashMergeAllowed === false ? [] : (['squash'] as const)),
    ...(rules.rebaseMergeAllowed === false ? [] : (['rebase'] as const)),
  ]
  const first = rules.viewerDefaultMergeMethod?.toLowerCase()

  return allowed.toSorted((left, right) => Number(right === first) - Number(left === first))
}

const runGraphQL = Effect.fn('github pull request graphql')(function* (
  github: ReturnType<typeof makeGitHubForge>,
  query: string,
  variables: Schema.Json,
  alias: string,
) {
  const raw = yield* github.graphql(query, variables)
  const envelope = yield* decodeGraphQLEnvelope(raw).pipe(
    Effect.mapError(
      () =>
        new PullRequestRefused({
          message: 'GitHub answered a pull request query this operation does not recognize.',
          hint: 'Retry once; if it keeps happening the GitHub API changed.',
        }),
    ),
  )
  const messages = (envelope.errors ?? []).map(error => error.message)
  if (messages.length > 0 && (envelope.data === undefined || envelope.data === null))
    return yield* Effect.fail(
      new PullRequestRefused({
        message: `GitHub refused the pull request query: ${messages[0]}`,
        hint: `Check that the token can read pull requests for this repository (\`notre secrets set ${alias}\`), then retry.`,
      }),
    )

  return { data: envelope.data, hasErrors: messages.length > 0 }
})

const githubAdapter = (input: {
  readonly owner: string
  readonly repo: string
  readonly github: ReturnType<typeof makeGitHubForge>
  readonly alias: string
  readonly http: HttpClient.HttpClient
}): RepositoryForge => ({
  image: address => PullRequestImages.github({ address, owner: input.owner, repo: input.repo, http: input.http, fileRequest: input.github.fileRequest }),
  list: state =>
    Effect.gen(function* () {
      const result = yield* runGraphQL(input.github, githubListQuery, { owner: input.owner, repo: input.repo, states: githubStates(state) }, input.alias)
      const data = yield* decodeListData(result.data).pipe(Effect.mapError(() => unrecognized('GitHub', 'a pull request list')))
      if (data.repository === null)
        return yield* Effect.fail(
          new PullRequestRefused({
            message: `GitHub could not read the repository ${input.owner}/${input.repo}.`,
            hint: `Check that the token sees this repository (\`notre secrets set ${input.alias}\`), then retry.`,
          }),
        )
      return yield* Effect.forEach(data.repository.pullRequests.nodes.slice(0, 50), node => rowOfNode(node, result.hasErrors))
    }),
  get: number =>
    Effect.gen(function* () {
      const result = yield* runGraphQL(input.github, githubGetQuery, { owner: input.owner, repo: input.repo, number }, input.alias)
      const data = yield* decodeGetData(result.data).pipe(Effect.mapError(() => unrecognized('GitHub', 'a pull request')))
      if (data.repository === null)
        return yield* Effect.fail(
          new PullRequestRefused({
            message: `GitHub could not read the repository ${input.owner}/${input.repo}.`,
            hint: `Check that the token sees this repository (\`notre secrets set ${input.alias}\`), then retry.`,
          }),
        )
      const node = data.repository.pullRequest
      if (node === null)
        return yield* Effect.fail(
          new PullRequestRefused({
            message: `GitHub has no pull request #${number} in ${input.owner}/${input.repo}.`,
            hint: 'List the repository pull requests with `notre vcs pull-request overview`, then retry with one of their numbers.',
          }),
        )
      const row = yield* rowOfNode(node, result.hasErrors)
      const changed = yield* input.github.pullRequestFiles({ number })
      const checks = yield* Effect.forEach(node.statusCheckRollup?.contexts?.nodes ?? [], checkOf)

      return {
        row,
        body: node.body,
        files: changed.files,
        filesCapped: changed.capped,
        checks,
        merge: row.state === 'open' ? { ...githubMergeState(node, data.repository, row), methods: githubMergeMethods(data.repository) } : null,
      }
    }),
  merge: input.github.mergePullRequest,
  search: ({ query, state, limit }) =>
    input.github.searchPullRequests({ query, state, limit }).pipe(
      Effect.map(hits =>
        hits.map((hit): PullRequestSearchHit => ({
          number: hit.number,
          title: hit.title,
          state: hit.state,
          author: hit.author,
          url: hit.url,
          updatedAt: hit.updatedAt,
        })),
      ),
    ),
})

const gitlabAdapter = (input: {
  readonly project: string
  readonly apiBase: string
  readonly gitlab: ReturnType<typeof makeGitLabForge>
  readonly http: HttpClient.HttpClient
}): RepositoryForge => ({
  image: address =>
    PullRequestImages.gitlab({ address, project: input.project, apiBase: input.apiBase, http: input.http, fileRequest: input.gitlab.fileRequest }),
  list: state => input.gitlab.pullRequestRows({ state }),
  get: number => input.gitlab.pullRequestDetail({ number }),
  merge: input.gitlab.mergePullRequest,
  search: ({ query, state, limit }) => input.gitlab.searchPullRequests({ query, state, limit }),
})

export const repositoryPullRequestContributions = (deps: RepositoryPullRequestDependencies): ReadonlyArray<Contribution> => {
  const http = deps.http
  /** A description with thirty pictures asks for them all at once: four at a time reach the forge. */
  const imageReads = Semaphore.makeUnsafe(4)

  const locate = makeKnownAnswer((root: string) =>
    Effect.gen(function* () {
      // With both forges off, a plain jj store without remotes can explain the refusal without starting jj.
      // Leave remote selection, includes and unfamiliar layouts to the CLI.
      if (!deps.forges.github?.secret && !deps.forges.gitlab?.secret) {
        const empty = yield* jjGitDir(deps.fs, deps.path, root).pipe(
          Effect.flatMap(dir => deps.fs.readFileString(deps.path.join(dir, 'config'))),
          Effect.map(config => !/remote|include/iu.test(config)),
          Effect.orElseSucceed(() => false),
        )
        if (empty) return { located: { root, vcs: 'jj' as const }, remote: undefined }
      }
      const located = yield* pullRequestRoot(deps, root)

      return { located, remote: yield* originRemote(deps, located) }
    }),
  )

  const lastFetch = makeKnownAnswer((root: string) => Effect.flatMap(pullRequestRoot(deps, root), located => readLastFetch(deps, located)))

  const prepare = (root: string) =>
    Effect.gen(function* () {
      const { located, remote } = yield* locate(root)
      if (remote === undefined)
        return yield* Effect.fail(
          new PullRequestRefused({
            message: `${located.root} has no origin remote to read pull requests from.`,
            hint: 'Add a GitHub or GitLab remote: `jj git remote add origin <url>` (or `git remote add origin <url>`), then retry.',
            reason: 'noRemote',
          }),
        )
      const target = yield* ForgeSelection.of({ remote, settings: deps.forges })
      const secret = deps.forges[target.forge]?.secret
      if (secret === undefined || secret.length === 0 || http === undefined) {
        const off = ForgeSelection.off(target.forge)
        return yield* Effect.fail(
          new PullRequestRefused({
            message: `Pull requests need a ${off.name} token: this installation configures no ${off.name} token reference.`,
            hint: off.hint,
            reason: 'noToken',
          }),
        )
      }
      const alias = pullRequestAlias(secret)
      const forge =
        target.forge === 'github'
          ? githubAdapter({
              owner: target.owner,
              repo: target.repo,
              github: makeGitHubForge({
                owner: target.owner,
                repo: target.repo,
                secret,
                client: http,
                apiBase: target.apiBase,
              }),
              alias,
              http,
            })
          : gitlabAdapter({
              project: target.project,
              apiBase: target.apiBase,
              gitlab: makeGitLabForge({
                project: target.project,
                secret,
                client: http,
                apiBase: target.apiBase,
              }),
              http,
            })
      const slug = target.forge === 'github' ? `${target.owner}/${target.repo}` : target.project

      return { root: located.root, slug, forge }
    })

  type RootSearchHit = PullRequestSearchHit & { readonly root: string; readonly project: string }
  type UnreadRepository = { readonly root: string; readonly reason: string; readonly hint: string }
  type RootSearchOutcome = { readonly hits: ReadonlyArray<RootSearchHit>; readonly unread: ReadonlyArray<UnreadRepository> }
  const refusedOutcome = (root: string, refusal: PullRequestRefused): RootSearchOutcome => ({
    hits: [],
    unread: [{ root, reason: refusal.message, hint: refusal.hint }],
  })

  const cache = new Map<string, { readonly readAt: number; readonly slug: string; readonly rows: ReadonlyArray<PullRequestRow> }>()
  const cachePut = (key: string, entry: { readonly readAt: number; readonly slug: string; readonly rows: ReadonlyArray<PullRequestRow> }) => {
    cache.delete(key)
    cache.set(key, entry)
    if (cache.size > 200) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
  }

  return [
    contribute(vcsPullRequestOverview).impl({
      name: 'repository-pull-requests',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const state = input.state ?? 'open'
          const prepared = yield* prepare(input.root)
          const key = `${prepared.root}\0${state}`
          const now = yield* Clock.currentTimeMillis
          const cached = cache.get(key)
          if (input.maxAge !== undefined && cached !== undefined && now >= cached.readAt && now - cached.readAt <= input.maxAge)
            return { root: prepared.root, readAt: cached.readAt, slug: cached.slug, rows: [...cached.rows] }
          const rows = yield* prepared.forge.list(state)
          const readAt = yield* Clock.currentTimeMillis
          cachePut(key, { readAt, slug: prepared.slug, rows })

          return { root: prepared.root, readAt, slug: prepared.slug, rows }
        }).pipe(Effect.withSpan('vcs pull request list', { attributes: { root: input.root, state: input.state ?? 'open' } })),
    }),
    contribute(vcsPullRequestGet).impl({
      name: 'repository-pull-requests',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const prepared = yield* prepare(input.root)
          return yield* prepared.forge.get(input.number)
        }).pipe(Effect.withSpan('vcs pull request get', { attributes: { root: input.root, number: input.number } })),
    }),
    contribute(vcsPullRequestMerge).impl({
      name: 'repository-pull-requests',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const prepared = yield* prepare(input.root)
          const merged = yield* (
            prepared.forge
              .merge({ number: input.number, method: input.method, headCommit: input.headCommit })
              // Refused or not, the lists kept for this repository may no longer say what the forge does.
              .pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    for (const [key, entry] of cache) if (entry.slug === prepared.slug) cache.delete(key)
                  }),
                ),
              )
          )

          return { number: input.number, mergeCommit: merged.mergeCommit }
        }).pipe(Effect.withSpan('vcs pull request merge', { attributes: { root: input.root, number: input.number, method: input.method } })),
    }),
    contribute(vcsPullRequestImage).impl({
      name: 'repository-pull-requests',
      strength: 'default',
      // The address stays out of the span: a file attached on GitLab is named by its secret.
      run: input =>
        prepare(input.root).pipe(
          Effect.flatMap(prepared => imageReads.withPermit(prepared.forge.image(input.url))),
          Effect.withSpan('vcs pull request image', { attributes: { root: input.root } }),
        ),
    }),
    contribute(vcsPullRequestSearch).impl({
      name: 'repository-pull-requests',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const roots =
            input.roots !== undefined
              ? input.roots
              : yield* Effect.gen(function* () {
                  const listed = yield* kernel.invoke(projectsList, { images: false }).pipe(Effect.exit)
                  if (Exit.isFailure(listed))
                    return yield* Effect.fail(
                      new PullRequestRefused({
                        message: 'The known projects could not be read to search their pull requests.',
                        hint: `Pass \`roots\` with the repositories to search, or enable the threads plugin (\`${enableThreadsCommand}\`), then retry.`,
                      }),
                    )

                  return listed.value.projects.map(project => project.path)
                })
          const limit = input.limit ?? 20
          const state = input.state ?? 'all'
          const results = yield* Effect.forEach(
            roots,
            root =>
              Effect.gen(function* () {
                const prepared = yield* Effect.result(prepare(root))
                if (prepared._tag === 'Failure') return refusedOutcome(root, prepared.failure)
                const found = yield* Effect.result(prepared.success.forge.search({ query: input.query, state, limit }))
                if (found._tag === 'Failure') return refusedOutcome(prepared.success.root, found.failure)
                const project = deps.path.basename(prepared.success.root)
                const outcome: RootSearchOutcome = {
                  hits: found.success.map(hit => ({ root: prepared.success.root, project, ...hit })),
                  unread: [],
                }

                return outcome
              }),
            { concurrency: roots.length <= 1 ? 1 : Math.min(4, roots.length) },
          )
          // Newest first across repositories, so the first one searched cannot use up the limit.
          const hits = results
            .flatMap(result => result.hits)
            .toSorted((a, b) => b.updatedAt - a.updatedAt)
            .slice(0, limit)
          const unread = results.flatMap(result => result.unread)

          return { hits, unread }
        }).pipe(Effect.withSpan('vcs pull request search', { attributes: { state: input.state ?? 'all', limit: input.limit ?? 20 } })),
    }),
    contribute(vcsLastFetch).impl({
      name: 'repository-pull-requests',
      strength: 'default',
      run: input => lastFetch(input.root).pipe(Effect.withSpan('vcs last fetch', { attributes: { root: input.root } })),
    }),
  ]
}

/**
 * The repository reads as tools: CLI, MCP, palette and agent tools from one declaration each. A description's picture is
 * none: its bytes are for a page, and as text they would only fill a terminal or a model's context.
 */
export const repositoryPullRequestExposures: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: vcsPullRequestOverview.id,
    cli: { capabilities: ['tools', 'workspace'] },
    render: {
      _tag: 'Text',
      lines: [
        '{slug}\tread {readAt|ago}',
        {
          each: 'rows',
          lines: ['#{number}\t{state}{draft|yes: (draft)}\tchecks {checks}\t{head} → {base}\t{title}\t{url}'],
          empty: 'no pull request in this state; --state all shows every one.',
        },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: vcsPullRequestGet.id,
    cli: { capabilities: ['tools', 'workspace'] },
    render: {
      _tag: 'Text',
      lines: [
        '#{row.number} {row.title} ({row.state}{row.draft|yes:, draft}, by {row.author|default:unknown})',
        '{row.head} → {row.base}\t{row.url}',
        { when: '{body}', lines: ['', '{body|chomp}'] },
        '',
        { each: 'checks', lines: ['check\t{state}\t{name}'] },
        { each: 'files', lines: ['{status}\t+{additions|default:?} -{deletions|default:?}\t{path}'] },
        { when: '{filesCapped|yes:1}', lines: [{ status: 'more files changed; the pull request page lists them all.' }] },
        { when: '{merge.state}', lines: ['merge\t{merge.state}\t{merge.reason|default:}'] },
      ],
    },
  },
  {
    _tag: 'View',
    operation: vcsPullRequestImage.id,
    reason: 'Only the pull request page needs the image bytes, which may come from a private repository.',
  },
  {
    _tag: 'Tool',
    operation: vcsPullRequestMerge.id,
    cli: { capabilities: ['tools', 'workspace'] },
    render: { _tag: 'Text', lines: ['merged #{number}\t{mergeCommit|default:commit not named}'] },
  },
  {
    _tag: 'Tool',
    operation: vcsPullRequestSearch.id,
    cli: { capabilities: ['tools', 'workspace'] },
    render: {
      _tag: 'Text',
      lines: [
        { each: 'hits', lines: ['{project}\t#{number}\t{state}\t{title}\t{url}'], empty: 'no pull request matches in the repositories that answered.' },
        { each: 'unread', lines: [{ status: '{root} was not searched: {reason} {hint}' }] },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: vcsLastFetch.id,
    cli: { capabilities: ['tools', 'workspace'] },
    render: { _tag: 'Text', lines: ['{vcs}\t{root}\t{at|ago|default:no fetch recorded}'] },
  },
]
