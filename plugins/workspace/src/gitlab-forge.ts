import { Secrets } from '@notrecode/runtime-contracts/secrets'
import { Effect, Option, Redacted, Schema } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { pullRequestAlias, PullRequestRefused, type PullRequestSummary } from './pull-request-contracts.ts'
import type { AuthorizedAddress, ProjectUpload, RepositoryFile } from './pull-request-image.ts'
import { forgeGitAccess, type ForgePullRequest } from './pull-request-fetch.ts'
import { ForgeAnswers } from './forge-answers.ts'
import type {
  PullRequestCheck,
  PullRequestFile,
  PullRequestMerge,
  PullRequestMergeMethod,
  PullRequestRow,
  PullRequestSearchHit,
} from './repository-pull-request-contracts.ts'

/**
 * One merge request as GitLab REST v4 records it. `iid` is the per-project number a URL shows, and `opened` is v4's name
 * for an open merge request, so both are mapped here rather than leaking into `PullRequestSummary`.
 */
const GitLabMergeRequest = Schema.Struct({
  iid: Schema.Int.check(Schema.isGreaterThan(0)),
  title: Schema.String,
  web_url: Schema.String,
  state: Schema.Literals(['opened', 'closed', 'merged', 'locked']),
  source_branch: Schema.String,
  target_branch: Schema.String,
})
type GitLabMergeRequest = typeof GitLabMergeRequest.Type
const decodeMergeRequests = Schema.decodeUnknownEffect(Schema.Array(GitLabMergeRequest))

/** What v4 calls the two states a thread shows: a merged or locked merge request is closed to us. */
const stateOf = (state: GitLabMergeRequest['state']): PullRequestSummary['state'] => (state === 'opened' ? 'open' : 'closed')

const convert = (mergeRequest: GitLabMergeRequest): PullRequestSummary => ({
  number: mergeRequest.iid,
  title: mergeRequest.title,
  url: mergeRequest.web_url,
  state: stateOf(mergeRequest.state),
  head: mergeRequest.source_branch,
  base: mergeRequest.target_branch,
})

const refused = (message: string, hint: string) => new PullRequestRefused({ message, hint })

/** A bounded, single-line slice of a response body: enough to say why, never a wholesale payload. */
const detail = (body: string) => body.replace(/\s+/gu, ' ').trim().slice(0, 200)

const GitLabMergeRequestRow = Schema.Struct({
  iid: Schema.Int.check(Schema.isGreaterThan(0)),
  title: Schema.String,
  web_url: Schema.String,
  state: Schema.Literals(['opened', 'closed', 'merged', 'locked']),
  source_branch: Schema.String,
  target_branch: Schema.String,
  sha: Schema.optionalKey(Schema.NullOr(Schema.String)),
  draft: Schema.optionalKey(Schema.Boolean),
  author: Schema.optionalKey(Schema.NullOr(Schema.Struct({ username: Schema.String }))),
  updated_at: Schema.String,
  merged_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
type GitLabMergeRequestRow = typeof GitLabMergeRequestRow.Type
const decodeMergeRequestRows = Schema.decodeUnknownEffect(Schema.Array(GitLabMergeRequestRow))

const GitLabChange = Schema.Struct({
  old_path: Schema.String,
  new_path: Schema.String,
  new_file: Schema.Boolean,
  deleted_file: Schema.Boolean,
  renamed_file: Schema.Boolean,
  diff: Schema.optionalKey(Schema.NullOr(Schema.String)),
  too_large: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  collapsed: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
})
type GitLabChange = typeof GitLabChange.Type

/** What a pipeline and one of its jobs share. */
const GitLabRun = {
  status: Schema.String,
  web_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
  started_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
  finished_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
} as const
/** `project_id` is the fork's for a pipeline that ran there. */
const GitLabPipeline = Schema.Struct({ ...GitLabRun, id: Schema.Int, project_id: Schema.optionalKey(Schema.NullOr(Schema.Int)) })
type GitLabPipeline = typeof GitLabPipeline.Type
const GitLabJob = Schema.Struct({ ...GitLabRun, name: Schema.String, allow_failure: Schema.optionalKey(Schema.NullOr(Schema.Boolean)) })
type GitLabJob = typeof GitLabJob.Type
const decodeJobs = Schema.decodeUnknownEffect(Schema.Array(GitLabJob))
const decodeProjectSquash = Schema.decodeUnknownEffect(Schema.Struct({ squash_option: Schema.optionalKey(Schema.NullOr(Schema.String)) }))
const decodeMerged = Schema.decodeUnknownEffect(
  Schema.Struct({
    merge_commit_sha: Schema.optionalKey(Schema.NullOr(Schema.String)),
    squash_commit_sha: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
)

const GitLabMergeRequestChanges = Schema.Struct({
  ...GitLabMergeRequestRow.fields,
  description: Schema.optionalKey(Schema.NullOr(Schema.String)),
  changes: Schema.Array(GitLabChange),
  head_pipeline: Schema.optionalKey(Schema.NullOr(GitLabPipeline)),
  detailed_merge_status: Schema.optionalKey(Schema.NullOr(Schema.String)),
  user: Schema.optionalKey(Schema.NullOr(Schema.Struct({ can_merge: Schema.optionalKey(Schema.NullOr(Schema.Boolean)) }))),
})
type GitLabMergeRequestChanges = typeof GitLabMergeRequestChanges.Type
const decodeMergeRequestChanges = Schema.decodeUnknownEffect(GitLabMergeRequestChanges)

/** One merge request with the commits its code is read at; `diff_refs` is null until GitLab has compared the branches. */
const GitLabMergeRequestCommits = Schema.Struct({
  ...GitLabMergeRequestRow.fields,
  source_project_id: Schema.NullOr(Schema.Int),
  target_project_id: Schema.Int,
  diff_refs: Schema.optionalKey(Schema.NullOr(Schema.Struct({ base_sha: Schema.NullOr(Schema.String) }))),
})
const decodeMergeRequestCommits = Schema.decodeUnknownEffect(GitLabMergeRequestCommits)

const rowState = (state: GitLabMergeRequestRow['state']): PullRequestRow['state'] => (state === 'opened' ? 'open' : state === 'merged' ? 'merged' : 'closed')

const timeOf = Effect.fn('gitlab merge request time')(function* (value: string) {
  const ms = Date.parse(value)
  if (Number.isNaN(ms))
    return yield* Effect.fail(refused('GitLab answered a merge request with an unreadable time.', 'Retry once; if it keeps happening the GitLab API changed.'))

  return ms
})

const rowOf = Effect.fn('gitlab merge request row')(function* (mergeRequest: GitLabMergeRequestRow) {
  const updatedAt = yield* timeOf(mergeRequest.updated_at)
  const mergedAt = mergeRequest.merged_at === undefined || mergeRequest.merged_at === null ? null : yield* timeOf(mergeRequest.merged_at)

  return {
    number: mergeRequest.iid,
    title: mergeRequest.title,
    url: mergeRequest.web_url,
    state: rowState(mergeRequest.state),
    draft: mergeRequest.draft ?? false,
    author: mergeRequest.author?.username ?? null,
    head: mergeRequest.source_branch,
    base: mergeRequest.target_branch,
    headCommit: mergeRequest.sha ?? null,
    mergeCommit: null,
    additions: null,
    deletions: null,
    checks: 'unknown' as const,
    failingChecks: [],
    reviewDecision: null,
    updatedAt,
    mergedAt,
  } satisfies PullRequestRow
})

const hitOf = (row: PullRequestRow): PullRequestSearchHit => ({
  number: row.number,
  title: row.title,
  state: row.state,
  author: row.author,
  url: row.url,
  updatedAt: row.updatedAt,
})

const stateQuery = (state: 'open' | 'closed' | 'all' | undefined) => (state === 'open' ? 'opened' : state === undefined || state === 'all' ? 'all' : 'closed')

const changeStatus = (change: GitLabChange) => {
  if (change.new_file) return 'added'
  if (change.deleted_file) return 'deleted'
  if (change.renamed_file) return 'renamed'
  return 'modified'
}

/** GitLab sends no counts, only the diff: its lines are counted, and a diff it left out or cut stays unknown. */
const changeLines = (change: GitLabChange): Pick<PullRequestFile, 'additions' | 'deletions'> => {
  const unknown = { additions: null, deletions: null }
  if (change.diff === undefined || change.diff === null || change.too_large === true || change.collapsed === true) return unknown
  const lines = change.diff.split('\n')
  const first = lines.findIndex(line => line.startsWith('@@'))
  if (first === -1) return change.renamed_file && change.diff.trim() === '' ? { additions: 0, deletions: 0 } : unknown
  const hunks = lines.slice(first)

  return { additions: hunks.filter(line => line.startsWith('+')).length, deletions: hunks.filter(line => line.startsWith('-')).length }
}

const runState = (status: string): PullRequestCheck['state'] => {
  if (status === 'success' || status === 'skipped') return 'passing'
  if (status === 'failed' || status === 'canceled' || status === 'canceling') return 'failing'
  if (['created', 'waiting_for_resource', 'waiting_for_callback', 'preparing', 'pending', 'running', 'scheduled'].includes(status)) return 'pending'
  return 'unknown'
}

/** The rollup of a merge request: null when its project ran no pipeline, absent when GitLab did not answer the field. */
const pipelineChecks = (pipeline: GitLabPipeline | null | undefined): PullRequestRow['checks'] =>
  pipeline === undefined ? 'unknown' : pipeline === null || pipeline.status === 'skipped' ? 'none' : runState(pipeline.status)

const runTime = (value: string | null | undefined): number | null => {
  const ms = value === undefined || value === null ? Number.NaN : Date.parse(value)
  return Number.isNaN(ms) ? null : ms
}

const checkOf = (name: string, run: GitLabJob | GitLabPipeline): PullRequestCheck => ({
  name,
  state: runState(run.status),
  startedAt: runTime(run.started_at),
  completedAt: runTime(run.finished_at),
  url: run.web_url ?? null,
})

/** What each `detailed_merge_status` GitLab documents asks of the person, in the order a page says it. */
const mergeBlocks = new Map<string, (row: PullRequestRow) => string>([
  ['draft_status', () => 'It is still a draft: mark it ready on GitLab first.'],
  ['conflict', row => `It conflicts with ${row.base}: rebase or merge ${row.base} into ${row.head}, push, then come back.`],
  ['need_rebase', row => `It is behind ${row.base}: rebase ${row.head}, push, then come back.`],
  ['ci_must_pass', () => 'Its pipeline must pass first.'],
  ['ci_still_running', () => 'Its pipeline must finish first.'],
  ['discussions_not_resolved', () => 'Every discussion must be resolved first, on GitLab.'],
  ['not_approved', () => 'It needs an approval first.'],
  ['requested_changes', () => 'A reviewer asked for changes.'],
  ['merge_request_blocked', () => 'Another merge request must be merged first.'],
  ['external_status_checks', () => 'An external status check must pass first.'],
])

const mergeState = (detail: GitLabMergeRequestChanges, row: PullRequestRow): Pick<PullRequestMerge, 'state' | 'reason'> => {
  if (detail.user?.can_merge === false)
    return { state: 'blocked', reason: `The account of this token may not merge into ${row.base}: ask someone who can, or use their token.` }
  const status = detail.detailed_merge_status ?? null
  if (status === null) return { state: 'unknown', reason: null }
  if (status === 'mergeable') return { state: 'ready', reason: null }
  if (status === 'checking' || status === 'unchecked' || status === 'preparing' || status === 'approvals_syncing') return { state: 'checking', reason: null }

  return {
    state: 'blocked',
    reason: mergeBlocks.get(status)?.(row) ?? `GitLab says it cannot merge yet (${status.replaceAll('_', ' ')}): its page names what is missing.`,
  }
}

const squashMethods = (option: string | null): ReadonlyArray<PullRequestMergeMethod> => {
  if (option === 'always') return ['squash']
  if (option === 'default_on') return ['squash', 'merge']
  if (option === 'default_off') return ['merge', 'squash']
  return ['merge']
}

export interface GitLabForgeOptions {
  /** The project path from the workspace own `origin`, subgroups included: `group/subgroup/project`. */
  readonly project: string
  /** The `secret:ALIAS` reference; resolved server-side per call and never returned. */
  readonly secret: string
  /** The transport: the fetch client in an installation, an in-process fake in tests. */
  readonly client: HttpClient.HttpClient
  /** The GitLab API origin, `https://gitlab.com/api/v4` by default; a self-hosted host or a test supplies its own. */
  readonly apiBase?: string | undefined
}

/**
 * The GitLab half of the forge seam: list and open merge requests with a token resolved from a `secret:ALIAS` reference.
 * The project path comes from the workspace own `origin`, so a caller cannot aim the token at another project; a redirect
 * is not followed, so a response cannot forward the token header. A merge request is GitLab's pull request: same two
 * states, same summary, so the operations above stay forge-neutral.
 */
export const makeGitLabForge = (options: GitLabForgeOptions) => {
  const apiBase = (options.apiBase ?? 'https://gitlab.com/api/v4').replace(/\/+$/u, '')
  const projectPath = `/projects/${encodeURIComponent(options.project)}/merge_requests`
  const host = apiBase.replace(/^[a-z][a-z0-9+.-]*:\/\//iu, '').split('/')[0] ?? apiBase

  const alias = pullRequestAlias(options.secret)

  /** The token itself, read from the secret store for one call. */
  const tokenOf = Effect.gen(function* () {
    const secrets = yield* Effect.serviceOption(Secrets)
    if (Option.isNone(secrets))
      return yield* Effect.fail(
        refused(
          'No secret store is loaded, so the GitLab token cannot be resolved.',
          'Enable the secrets plugin (`notre plugins enable secrets`), then retry.',
        ),
      )

    return yield* secrets.value
      .resolve(options.secret)
      .pipe(
        Effect.mapError(() =>
          refused(
            `The GitLab token ${options.secret} is not set.`,
            'Run `notre secrets set ' + alias + '`, or export that variable in the server environment.',
          ),
        ),
      )
  })

  const request = (input: {
    readonly method: 'GET' | 'POST' | 'PUT'
    readonly query?: string
    readonly body?: string
    readonly path?: string
    /** What a refused call means for this request; undefined leaves the status to the words below. */
    readonly refusal?: (status: number, body: string) => PullRequestRefused | undefined
  }) =>
    Effect.gen(function* () {
      const token = yield* tokenOf
      const url = `${apiBase}${input.path ?? projectPath}${input.query ?? ''}`
      const call = HttpClientRequest.make(input.method)(url).pipe(
        HttpClientRequest.setHeader('private-token', Redacted.value(token)),
        HttpClientRequest.setHeader('accept', 'application/json'),
      )
      const response = yield* options.client
        .execute(input.body === undefined ? call : call.pipe(HttpClientRequest.bodyText(input.body, 'application/json')))
        .pipe(
          // Refuse a redirect instead of following it: a 302 to another host would forward the private token header, and
          // the configured API origin is the only place this token may go.
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'error', credentials: 'omit' }),
          Effect.mapError(() => refused('GitLab could not be reached.', `Check that this machine can reach ${host}, then retry.`)),
        )
      const status = response.status
      if (status >= 200 && status < 300)
        return yield* response.json.pipe(
          Effect.mapError(() => refused('GitLab answered with no readable JSON.', 'Retry once; a proxy may be rewriting the response.')),
        )
      const body = yield* response.text.pipe(Effect.orElseSucceed(() => ''))
      const limited = status === 429 || (status === 403 && response.headers['ratelimit-remaining'] === '0')
      if (limited) return yield* Effect.fail(refused('GitLab rate limit reached.', 'Wait for the rate limit to reset (at most an hour), then retry.'))
      const known = input.refusal?.(status, body)
      if (known !== undefined) return yield* Effect.fail(known)
      if (status === 400 || status === 409 || status === 422)
        return yield* Effect.fail(
          refused(
            `GitLab refused the merge request: ${detail(body)}`,
            input.method === 'POST'
              ? 'Push the branch first (`jj git push --bookmark <branch>`), then retry.'
              : 'Check the branch filter and the project path, then retry.',
          ),
        )
      if (status === 401 || status === 403)
        return yield* Effect.fail(
          refused(`GitLab refused the token (${status}).`, 'Give the token the `api` scope: `notre secrets set ' + alias + '`, then retry.'),
        )
      if (status === 404)
        return yield* Effect.fail(
          new PullRequestRefused({
            message: `GitLab answered 404: ${detail(body)}`,
            hint: `Check the remote and that the token can see ${options.project}.`,
            reason: 'notFound',
          }),
        )
      return yield* Effect.fail(refused(`GitLab request failed (${status}: ${detail(body)}).`, 'Retry once; if it persists, check the GitLab status page.'))
    }).pipe(Effect.withSpan('pull request request', { attributes: { project: options.project, method: input.method } }))

  /**
   * The jobs of a merge request's pipeline, a manual one left out until somebody starts it. When they cannot be read (a
   * fork's pipeline, a token without the scope) the pipeline stands for them: its result is known either way.
   */
  const pipelineJobs = (pipeline: GitLabPipeline) =>
    request({
      method: 'GET',
      path: `/projects/${pipeline.project_id ?? encodeURIComponent(options.project)}/pipelines/${pipeline.id}/jobs`,
      query: '?per_page=100',
    }).pipe(
      Effect.flatMap(decodeJobs),
      Effect.map(jobs => ({
        checks: jobs.filter(job => job.status !== 'manual').map(job => checkOf(job.allow_failure === true ? `${job.name} (allowed to fail)` : job.name, job)),
        failing: jobs.filter(job => job.allow_failure !== true && runState(job.status) === 'failing').map(job => job.name),
      })),
      Effect.orElseSucceed(() => ({ checks: [checkOf('Pipeline', pipeline)], failing: [] })),
    )

  /** How the project lets a merge request be squashed; a project that cannot be read offers the plain merge. */
  const mergeMethods = request({ method: 'GET', path: `/projects/${encodeURIComponent(options.project)}` }).pipe(
    Effect.flatMap(decodeProjectSquash),
    Effect.map(project => squashMethods(project.squash_option ?? null)),
    Effect.orElseSucceed(() => squashMethods(null)),
  )

  return {
    /** Merge requests of the project, optionally only one branch ones. */
    list: (input: { readonly head?: string | undefined; readonly state?: 'open' | 'closed' | 'all' | undefined }) =>
      Effect.gen(function* () {
        const state = input.state === 'open' ? 'opened' : (input.state ?? 'all')
        const head = input.head === undefined ? '' : `&source_branch=${encodeURIComponent(input.head)}`
        const json = yield* request({ method: 'GET', query: `?state=${state}&per_page=50${head}` })
        const rows = yield* decodeMergeRequests(json).pipe(
          Effect.mapError(() =>
            refused('GitLab answered a merge request this operation does not recognize.', 'Retry once; if it keeps happening the GitLab API changed.'),
          ),
        )

        return rows.map(convert)
      }),
    create: (input: { readonly title: string; readonly body: string; readonly head: string; readonly base: string }) =>
      Effect.gen(function* () {
        const json = yield* request({
          method: 'POST',
          body: JSON.stringify({ source_branch: input.head, target_branch: input.base, title: input.title, description: input.body }),
        })
        const row = yield* Schema.decodeUnknownEffect(GitLabMergeRequest)(json).pipe(
          Effect.mapError(() =>
            refused('GitLab answered a merge request this operation does not recognize.', 'Retry once; if it keeps happening the GitLab API changed.'),
          ),
        )

        return convert(row)
      }),
    pullRequestRows: (input: { readonly state?: 'open' | 'closed' | 'all' | undefined }) =>
      Effect.gen(function* () {
        const json = yield* request({
          method: 'GET',
          query: `?state=${stateQuery(input.state)}&per_page=50&order_by=updated_at`,
        })
        const rows = yield* decodeMergeRequestRows(json).pipe(
          Effect.mapError(() =>
            refused('GitLab answered a merge request this operation does not recognize.', 'Retry once; if it keeps happening the GitLab API changed.'),
          ),
        )
        const mapped = yield* Effect.forEach(rows, row => rowOf(row))

        return mapped.slice(0, 50)
      }),
    pullRequestDetail: (input: { readonly number: number }) =>
      Effect.gen(function* () {
        const json = yield* request({ method: 'GET', path: `${projectPath}/${input.number}/changes` })
        const detail = yield* decodeMergeRequestChanges(json).pipe(
          Effect.mapError(() =>
            refused('GitLab answered a merge request this operation does not recognize.', 'Retry once; if it keeps happening the GitLab API changed.'),
          ),
        )
        const base = yield* rowOf(detail)
        const pipeline = detail.head_pipeline
        const [jobs, methods] = yield* Effect.all(
          [
            pipeline === undefined || pipeline === null ? Effect.succeed({ checks: [], failing: [] }) : pipelineJobs(pipeline),
            base.state === 'open' ? mergeMethods : Effect.succeed(null),
          ],
          { concurrency: 2 },
        )
        const row = { ...base, checks: pipelineChecks(pipeline), failingChecks: jobs.failing }

        return {
          row,
          body: detail.description ?? '',
          files: detail.changes.slice(0, 100).map(change => ({
            path: change.new_path,
            status: changeStatus(change),
            ...changeLines(change),
          })),
          filesCapped: detail.changes.length > 100,
          checks: jobs.checks,
          merge: methods === null ? null : { ...mergeState(detail, row), methods },
        }
      }),
    /** Merges one merge request; `headCommit` makes GitLab refuse a branch that moved since it was looked at. */
    mergePullRequest: (input: { readonly number: number; readonly method: PullRequestMergeMethod; readonly headCommit?: string | undefined }) =>
      Effect.gen(function* () {
        if (input.method === 'rebase')
          return yield* Effect.fail(
            refused('GitLab has no rebase merge to ask for: the project’s own setting decides it.', 'Choose `merge` or `squash`, then retry.'),
          )
        const json = yield* request({
          method: 'PUT',
          path: `${projectPath}/${input.number}/merge`,
          body: JSON.stringify({ squash: input.method === 'squash', ...(input.headCommit === undefined ? {} : { sha: input.headCommit }) }),
          refusal: (status, body) => {
            const why = ForgeAnswers.message(body)
            if (status === 409)
              return refused(`!${input.number} changed since you looked at it, so it was not merged.`, 'Refresh, look at the new commits, then merge again.')
            if (status === 400 || status === 405 || status === 406 || status === 422)
              return refused(`GitLab did not merge !${input.number}: ${why}`, 'Clear what its GitLab page names, then refresh.')
            if (status === 401 || status === 403)
              return refused(
                `The GitLab token may not merge here: ${why}`,
                `Give the token the \`api\` scope, from an account that may merge, then \`notre secrets set ${alias} --replace\`.`,
              )
            return undefined
          },
        })
        const merged = yield* decodeMerged(json).pipe(
          Effect.mapError(() =>
            refused('GitLab answered a merge this operation does not recognize.', 'Refresh: the merge request’s state says whether it merged.'),
          ),
        )

        return { mergeCommit: merged.merge_commit_sha ?? merged.squash_commit_sha ?? null }
      }),
    /** Where a file attached to this project, or kept in its repository, is read with the token. */
    fileRequest: (file: RepositoryFile | ProjectUpload) =>
      Effect.map(tokenOf, (token): AuthorizedAddress => {
        const project = `${apiBase}/projects/${encodeURIComponent(options.project)}`
        return {
          url:
            file._tag === 'Upload'
              ? `${project}/uploads/${encodeURIComponent(file.secret)}/${encodeURIComponent(file.name)}`
              : `${project}/repository/files/${encodeURIComponent(file.path)}/raw?ref=${encodeURIComponent(file.ref)}`,
          headers: { 'private-token': Redacted.value(token) },
        }
      }),
    /** One merge request as the code viewer's fetch reads it. */
    pullRequestCommits: (number: number): Effect.Effect<ForgePullRequest, PullRequestRefused> =>
      Effect.gen(function* () {
        const json = yield* request({ method: 'GET', path: `${projectPath}/${number}` })
        const row = yield* decodeMergeRequestCommits(json).pipe(
          Effect.mapError(() =>
            refused('GitLab answered a merge request this operation does not recognize.', 'Retry once; if it keeps happening the GitLab API changed.'),
          ),
        )
        const headCommit = row.sha ?? null
        if (headCommit === null)
          return yield* Effect.fail(
            refused(`Pull request #${number} has no commit yet.`, `Push a commit to ${row.source_branch}, then open the pull request again.`),
          )

        return {
          number: row.iid,
          title: row.title,
          url: row.web_url,
          repositoryUrl: `${row.web_url.split('/-/merge_requests/')[0] ?? row.web_url}.git`,
          state: rowState(row.state),
          author: row.author?.username ?? 'ghost',
          crossRepository: row.source_project_id !== row.target_project_id,
          // GitLab names the fork by a project id only.
          fork: null,
          headName: row.source_branch,
          baseName: row.target_branch,
          headCommit,
          baseCommit: row.diff_refs?.base_sha ?? null,
        }
      }),
    /** How git reads this project's code with the token. */
    gitAccess: Effect.gen(function* () {
      const token = yield* tokenOf

      return forgeGitAccess({
        // The API and the repositories share an origin (and a self-hosted GitLab's path prefix).
        root: apiBase.replace(/\/api\/v4$/u, ''),
        repository: options.project,
        user: 'oauth2',
        token,
        hint: `Give the token the \`read_repository\` scope next to \`read_api\`: create one on GitLab, then \`notre secrets set ${alias} --replace\`.`,
      })
    }),
    searchPullRequests: (input: { readonly query: string; readonly state: 'open' | 'closed' | 'all'; readonly limit: number }) =>
      Effect.gen(function* () {
        const json = yield* request({
          method: 'GET',
          query: `?search=${encodeURIComponent(input.query)}&state=${stateQuery(input.state)}&per_page=${input.limit}&order_by=updated_at`,
        })
        const rows = yield* decodeMergeRequestRows(json).pipe(
          Effect.mapError(() =>
            refused('GitLab answered a merge request this operation does not recognize.', 'Retry once; if it keeps happening the GitLab API changed.'),
          ),
        )
        const mapped = yield* Effect.forEach(rows, row => rowOf(row))

        return mapped.slice(0, input.limit).map(hitOf)
      }),
  }
}
