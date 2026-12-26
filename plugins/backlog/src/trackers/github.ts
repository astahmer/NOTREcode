import { Duration, Effect, Option, type PlatformError, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { type TrackerChange, TrackerFailure, type TrackerIssue, type TrackerSource } from '../contracts.ts'

/**
 * GitHub issues through the official `gh` CLI (golden rule 7: the user's own login, never an extracted token). The
 * source names the repository (`repo: owner/repo`); `command` may point at an absolute `gh` (or a fake in tests) and
 * `args` prefixes every call.
 */

const maxOutputBytes = 8 * 1024 * 1024
const timeout = Duration.seconds(60)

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

const decoder = new TextDecoder()
const collect = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) =>
  Stream.runFold(
    stream,
    () => ({ text: '', bytes: 0 }),
    (state, chunk) =>
      state.bytes > maxOutputBytes ? state : { text: state.text + decoder.decode(chunk, { stream: true }), bytes: state.bytes + chunk.length },
  ).pipe(Effect.map(state => state.text))

/** Issues read per GitHub source: `gh issue list` pages through the API until it has this many. */
const githubReadLimit = 10_000

/**
 * A program's own words without the credentials they may hold: GitHub tokens and the user part of an address. What `gh`
 * and git print ends up in an error, a span and a page, and none of them may carry a token.
 */
export const withoutCredentials = (text: string): string =>
  text
    .replace(/\b(?:gh[a-z]_\w+|github_pat_\w+)/gu, '[token]')
    .replace(/(authorization:\s*(?:token|bearer|basic)\s+)\S+/giu, '$1[token]')
    .replace(/([a-z][a-z+]*:\/\/)[^@/\s]+@/giu, '$1')

/**
 * The `gh` runner both GitHub consumers share (the backlog's tracker and the workstream's Issues adapter): one spawn
 * per call, a 60 s budget, the source's `command`/`args` (a fake in tests) and its recovery hint. Nothing here touches
 * the network by itself.
 */
export const makeGithubGh = Effect.fn('github gh runner')(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

  return (source: TrackerSource, args: ReadonlyArray<string>) => {
    const command = source.command ?? 'gh'
    const fail = (message: string, hint: string) => new TrackerFailure({ source: source.id, message, hint })
    return Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(command, [...(source.args ?? []), ...args], { stdin: 'ignore', extendEnv: true, forceKillAfter: '1 second' }),
        )
        const [exitCode, stdout, stderr] = yield* Effect.all([handle.exitCode, collect(handle.stdout), collect(handle.stderr)], { concurrency: 'unbounded' })

        return { exitCode: Number(exitCode), stdout, stderr }
      }),
    ).pipe(
      Effect.mapError(error =>
        fail(
          `${command} could not start: ${error.message}`,
          'install the GitHub CLI and run `gh auth login`, or set the source `command` to its absolute path',
        ),
      ),
      Effect.timeoutOption(timeout),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              fail(`gh ${args.slice(0, 2).join(' ')} did not finish within 60 s`, 'check the network and `gh auth status`, then run backlog.sync again'),
            ),
          onSome: result =>
            result.exitCode === 0
              ? Effect.succeed(result.stdout)
              : Effect.fail(
                  fail(
                    `gh ${args.slice(0, 2).join(' ')} exited ${result.exitCode}: ${withoutCredentials(result.stderr.trim()).slice(0, 500)}`,
                    'run the same gh command in a terminal; `gh auth status` must show a login with access to the repository',
                  ),
                ),
        }),
      ),
      Effect.withSpan('github gh', { attributes: { source: source.id, verb: args.slice(0, 2).join(' ') } }),
    )
  }
})

export const makeGithubTracker = Effect.gen(function* () {
  const gh = yield* makeGithubGh()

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
      const output = yield* gh(source, [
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
        const output = yield* gh(source, ['issue', 'comment', number, '--repo', repo, '--body', change.body])
        return { externalId: commentId(output.trim(), output.trim()) }
      }
      const verb = change.state === 'closed' ? 'close' : 'reopen'
      yield* gh(source, ['issue', verb, number, '--repo', repo, ...(change.comment === null ? [] : ['--comment', change.comment])])

      return { externalId: null }
    })

  return { fetch, push }
})
