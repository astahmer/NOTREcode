import { Effect, Schema } from 'effect'
import { type GithubCliFailed, makeGithubGh } from '@notrecode/host/github-cli'
import { type TrackerChange, TrackerFailure, type TrackerIssue, type TrackerSource } from '../contracts.ts'

/**
 * GitHub issues through the official `gh` CLI (golden rule 7: the person's own login, never an extracted token). The
 * source names the repository (`repo: owner/repo`); `command` may point at an absolute `gh` (or a fake in tests) and
 * `args` prefixes every call. The runner itself lives in `@notrecode/host/github-cli`, shared with every other GitHub reader.
 */

const GhComment = Schema.Struct({
  id: Schema.String,
  author: Schema.NullOr(Schema.Struct({ login: Schema.String })),
  body: Schema.String,
  createdAt: Schema.String,
  url: Schema.optionalKey(Schema.String),
})

const GhIssue = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  body: Schema.String,
  state: Schema.String,
  labels: Schema.Array(Schema.Struct({ name: Schema.String })),
  updatedAt: Schema.String,
  url: Schema.String,
  comments: Schema.Array(GhComment),
})
const decodeIssues = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(GhIssue)))

/** A comment's stable id is the `issuecomment-<n>` anchor `gh issue comment` prints, so a pushed comment is recognized on the next fetch. */
const commentId = (url: string | undefined, fallback: string) => /#(issuecomment-\d+)$/u.exec(url ?? '')?.[1] ?? fallback

const keyOf = (repo: string, number: number) => `${repo}#${number}`
const numberOf = (key: string) => key.slice(key.lastIndexOf('#') + 1)

const toIssue = (repo: string, issue: typeof GhIssue.Type): TrackerIssue => ({
  key: keyOf(repo, issue.number),
  url: issue.url,
  title: issue.title,
  body: issue.body,
  state: issue.state.toLowerCase() === 'closed' ? 'closed' : 'open',
  // `gh issue list` does not say whether a closed issue was completed or not planned.
  resolution: null,
  labels: issue.labels.map(label => label.name),
  version: issue.updatedAt,
  comments: issue.comments.map(comment => ({
    id: commentId(comment.url, comment.id),
    author: comment.author?.login ?? 'ghost',
    body: comment.body,
    at: Date.parse(comment.createdAt) || 0,
  })),
  // `gh issue list --json` exposes no blocked-by field, so GitHub issues never carry a dependency.
  blockedBy: [],
})

/** Issues read per GitHub source: `gh issue list` pages through the API until it has this many. */
const githubReadLimit = 10_000

/** A shared `gh` failure as the backlog's tracker failure: the recovery hint names the backlog's own command. */
export const githubTrackerFailure = (source: TrackerSource, error: GithubCliFailed) =>
  new TrackerFailure({
    source: source.id,
    message: error.message,
    hint:
      error.reason === 'CouldNotStart'
        ? 'install the GitHub CLI and run `gh auth login`, or set the source `command` to its absolute path'
        : error.reason === 'DidNotFinish'
          ? 'check the network and `gh auth status`, then run backlog.sync again'
          : 'run the same gh command in a terminal; `gh auth status` must show a login with access to the repository',
  })

export const makeGithubTracker = Effect.gen(function* () {
  const gh = yield* makeGithubGh()

  const run = (source: TrackerSource, args: ReadonlyArray<string>) =>
    gh({ command: source.command ?? 'gh', prefix: source.args ?? [], args }).pipe(Effect.mapError(error => githubTrackerFailure(source, error)))

  const repoOf = (source: TrackerSource) =>
    source.repo === undefined
      ? Effect.fail(
          new TrackerFailure({
            source: source.id,
            message: 'a github source needs `repo`',
            hint: 'set `repo: "owner/name"` on the source in plugins.builtin.backlog.config.sources',
          }),
        )
      : Effect.succeed(source.repo)

  const fetch = (source: TrackerSource) =>
    Effect.gen(function* () {
      const repo = yield* repoOf(source)
      const labels = (source.labels ?? []).flatMap(label => ['--label', label])
      const output = yield* run(source, [
        'issue',
        'list',
        '--repo',
        repo,
        '--state',
        'all',
        '--limit',
        String(githubReadLimit + 1),
        '--json',
        'number,title,body,state,labels,updatedAt,url,comments',
        ...labels,
      ])
      const issues = yield* decodeIssues(output).pipe(
        Effect.mapError(
          error =>
            new TrackerFailure({
              source: source.id,
              message: `gh printed unexpected JSON: ${error.message}`,
              hint: 'update the GitHub CLI (`gh --version` ≥ 2.40)',
            }),
        ),
      )

      // `gh` pages through the API up to the limit; one more than the limit says whether anything was left unread.
      return { issues: issues.slice(0, githubReadLimit).map(issue => toIssue(repo, issue)), complete: issues.length <= githubReadLimit && labels.length === 0 }
    })

  const push = (source: TrackerSource, key: string, change: TrackerChange) =>
    Effect.gen(function* () {
      const repo = yield* repoOf(source)
      const number = numberOf(key)
      if (change._tag === 'Create' || change._tag === 'Update')
        return yield* new TrackerFailure({
          source: source.id,
          message: `the github tracker cannot ${change._tag === 'Create' ? 'create' : 'update'} issues yet`,
          hint: 'sync work files to Linear for now; GitHub Issues writes come with the GitHub adapter (plans/work/workstream-backends.md B9)',
        })
      if (change._tag === 'Comment') {
        const output = yield* run(source, ['issue', 'comment', number, '--repo', repo, '--body', change.body])
        return { externalId: commentId(output.trim(), output.trim()) }
      }
      const verb = change.state === 'closed' ? 'close' : 'reopen'
      yield* run(source, ['issue', verb, number, '--repo', repo, ...(change.comment === null ? [] : ['--comment', change.comment])])

      return { externalId: null }
    })

  return { fetch, push }
})
