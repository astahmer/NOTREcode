import type { TrackerSource } from '@notrecode/outside-sync/sources'
import { githubTrackerFailure, type TrackerFailure } from '@notrecode/backlog/contracts'
import { makeGithubGh } from '@notrecode/host/github-cli'
import type { PullPage, RemoteEntity, WriteRequest, Written } from '@notrecode/outside-sync/contracts'
import { WorkstreamFailure } from '@notrecode/workstream/contracts'
import { Effect, Schema } from 'effect'

/**
 * The GitHub Issues backend (plans/work/workstream-backends.md B9, owner decision 1): a phase owns a milestone and a plan
 * an issue whose body is its task list. It reads and writes through the official `gh` CLI, using the backlog tracker's
 * runner, so the whole adapter is testable against a fake `gh` script.
 *
 * A remote id is `issue:<number>` or `milestone:<number>`: a GitHub number never changes, and it is what every `gh`
 * command takes. A created issue carries an HTML comment with the outbox's idempotency key, so a create whose answer was
 * lost is found again instead of sent twice.
 */

const markerOf = (key: string) => `<!-- notre-sync:${key} -->`
const markerPattern = /\n*<!-- notre-sync:[A-Za-z0-9:._-]+ -->\s*$/u

/** The task list as a person reads it in the issue body, without the sync's own marker. */
const checklistOfBody = (body: string): string => body.replace(markerPattern, '').trimEnd()

const bodyOf = (input: { readonly key: string; readonly checklist: unknown }): string =>
  `${typeof input.checklist === 'string' ? input.checklist : ''}\n\n${markerOf(input.key)}`

const statusOf = (state: string): 'open' | 'done' => (state.toLowerCase() === 'closed' ? 'done' : 'open')

const GhIssue = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  body: Schema.String,
  state: Schema.String,
  updatedAt: Schema.String,
})
type GhIssue = typeof GhIssue.Type
const decodeIssues = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(GhIssue)))

const GhMilestone = Schema.Struct({ number: Schema.Int, title: Schema.String, state: Schema.String, updated_at: Schema.String })
type GhMilestone = typeof GhMilestone.Type
const decodeMilestones = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(GhMilestone)))

const issueLimit = 5_000

/** The issue body as the engine compares it, and the object it projects to. */
const entityOfIssue = (issue: GhIssue): RemoteEntity => ({
  remoteId: `issue:${issue.number}`,
  version: issue.updatedAt,
  fields: { kind: 'issue', title: issue.title, checklist: checklistOfBody(issue.body), status: statusOf(issue.state) },
})

const entityOfMilestone = (milestone: GhMilestone): RemoteEntity => ({
  remoteId: `milestone:${milestone.number}`,
  version: milestone.updated_at,
  fields: { kind: 'milestone', title: milestone.title, checklist: '', status: statusOf(milestone.state) },
})

const failureOf = (error: TrackerFailure) => new WorkstreamFailure({ message: error.message, hint: error.hint })

export const GithubWorkBackend = Effect.fn('workstream github backend')(function* (input: {
  readonly repo: string
  readonly command: string | undefined
  readonly args: ReadonlyArray<string> | undefined
}) {
  const gh = yield* makeGithubGh()
  let source: TrackerSource = { id: `github:${input.repo}`, kind: 'github', repo: input.repo }
  if (input.command !== undefined) source = { ...source, command: input.command }
  if (input.args !== undefined) source = { ...source, args: [...input.args] }
  const run = (args: ReadonlyArray<string>) =>
    gh({ command: source.command ?? 'gh', prefix: source.args ?? [], args }).pipe(Effect.mapError(error => failureOf(githubTrackerFailure(source, error))))

  const issues = Effect.gen(function* () {
    const output = yield* run([
      'issue',
      'list',
      '--repo',
      input.repo,
      '--state',
      'all',
      '--limit',
      String(issueLimit),
      '--json',
      'number,title,body,state,updatedAt',
    ])
    return yield* decodeIssues(output).pipe(
      Effect.mapError(
        error => new WorkstreamFailure({ message: `gh printed unexpected JSON: ${error.message}`, hint: 'Update the GitHub CLI (`gh --version` >= 2.40).' }),
      ),
    )
  })

  const milestones = Effect.gen(function* () {
    const output = yield* run(['api', 'repos/' + input.repo + '/milestones?state=all&per_page=100'])
    return yield* decodeMilestones(output).pipe(
      Effect.mapError(
        error =>
          new WorkstreamFailure({
            message: `gh api printed unexpected JSON: ${error.message}`,
            hint: 'Update the GitHub CLI and check that the sign-in can read milestones.',
          }),
      ),
    )
  })

  const pull = (_page: { readonly cursor: string | null }): Effect.Effect<PullPage, WorkstreamFailure> =>
    Effect.gen(function* () {
      const found = yield* issues
      const phases = yield* milestones

      return {
        items: [...found.map(entityOfIssue), ...phases.map(entityOfMilestone)],
        cursor: null,
        // `gh issue list` pages through the API to the limit: reaching it means something was left unread.
        complete: found.length < issueLimit,
      }
    }).pipe(Effect.withSpan('workstream github pull'))

  const viewIssue = (number: string) =>
    Effect.gen(function* () {
      const output = yield* run(['issue', 'view', number, '--repo', input.repo, '--json', 'number,title,body,state,updatedAt'])
      const decoded = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(GhIssue))(output).pipe(
        Effect.mapError(error => new WorkstreamFailure({ message: `gh issue view printed unexpected JSON: ${error.message}`, hint: 'Update the GitHub CLI.' })),
      )

      return { remoteId: `issue:${decoded.number}`, version: decoded.updatedAt, fields: entityOfIssue(decoded).fields } satisfies Written
    })

  const writtenMilestone = (milestone: GhMilestone): Written => ({
    remoteId: `milestone:${milestone.number}`,
    version: milestone.updated_at,
    fields: entityOfMilestone(milestone).fields,
  })

  const writeIssue = (request: WriteRequest): Effect.Effect<Written, WorkstreamFailure> =>
    Effect.gen(function* () {
      const number = request.remoteId === null ? undefined : request.remoteId.replace(/^issue:/u, '')
      if (request.op === 'create') {
        // A create whose answer was lost is found by its marker instead of being sent twice.
        const found = yield* issues
        const marker = markerOf(request.idempotencyKey)
        const existing = found.find(issue => issue.body.includes(marker))
        if (existing !== undefined) return yield* viewIssue(String(existing.number))
        const title = String(request.patch.title ?? '')
        const body = bodyOf({ key: request.idempotencyKey, checklist: request.patch.checklist })
        const created = yield* run(['issue', 'create', '--repo', input.repo, '--title', title, '--body', body])
        const createdNumber = created.trim().split('/').pop() ?? ''
        if (request.patch.status === 'done') yield* run(['issue', 'close', createdNumber, '--repo', input.repo])
        return yield* viewIssue(createdNumber)
      }
      if (number === undefined)
        return yield* new WorkstreamFailure({
          message: 'an update needs the issue it updates',
          hint: 'Run the sync again: it re-reads the tracker before writing.',
        })
      if (request.op === 'archive') {
        yield* run(['issue', 'close', number, '--repo', input.repo])
        return yield* viewIssue(number)
      }
      const args = ['issue', 'edit', number, '--repo', input.repo]
      if (typeof request.patch.title === 'string') args.push('--title', request.patch.title)
      if (typeof request.patch.checklist === 'string') args.push('--body', request.patch.checklist)
      if (args.length > 4) yield* run(args)
      if (request.patch.status === 'done') yield* run(['issue', 'close', number, '--repo', input.repo])
      if (request.patch.status === 'open') yield* run(['issue', 'reopen', number, '--repo', input.repo])
      return yield* viewIssue(number)
    })

  const writeMilestone = (request: WriteRequest): Effect.Effect<Written, WorkstreamFailure> =>
    Effect.gen(function* () {
      const number = request.remoteId === null ? undefined : request.remoteId.replace(/^milestone:/u, '')
      if (request.op === 'create') {
        const title = String(request.patch.title ?? '')
        const known = yield* milestones
        const existing = known.find(milestone => milestone.title === title && milestone.state === 'open')
        if (existing !== undefined) return writtenMilestone(existing)
        const created = yield* run(['api', '-X', 'POST', `repos/${input.repo}/milestones`, '-f', `title=${title}`, '-f', 'state=open'])
        const decoded = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(GhMilestone))(created).pipe(
          Effect.mapError(error => new WorkstreamFailure({ message: `gh api printed unexpected JSON: ${error.message}`, hint: 'Update the GitHub CLI.' })),
        )
        return writtenMilestone(decoded)
      }
      if (number === undefined)
        return yield* new WorkstreamFailure({
          message: 'an update needs the milestone it updates',
          hint: 'Run the sync again: it re-reads the tracker before writing.',
        })
      const args = ['api', '-X', 'PATCH', `repos/${input.repo}/milestones/${number}`]
      if (typeof request.patch.title === 'string') args.push('-f', `title=${request.patch.title}`)
      if (request.patch.status === 'done' || request.op === 'archive') args.push('-f', 'state=closed')
      if (request.patch.status === 'open') args.push('-f', 'state=open')
      if (args.length > 5) yield* run(args)
      const read = yield* run(['api', `repos/${input.repo}/milestones/${number}`])
      const decoded = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(GhMilestone))(read).pipe(
        Effect.mapError(error => new WorkstreamFailure({ message: `gh api printed unexpected JSON: ${error.message}`, hint: 'Update the GitHub CLI.' })),
      )

      return writtenMilestone(decoded)
    })

  const write = (request: WriteRequest): Effect.Effect<Written, WorkstreamFailure> =>
    (request.patch.kind === 'milestone' || request.remoteId?.startsWith('milestone:') === true ? writeMilestone(request) : writeIssue(request)).pipe(
      Effect.withSpan('workstream github write', { attributes: { op: request.op } }),
    )

  return { pull, write, source }
})
