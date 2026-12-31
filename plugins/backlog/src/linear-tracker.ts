import type { TrackerSource } from '@notrecode/outside-sync/sources'
import { Effect, Redacted, Schema } from 'effect'
import { HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http'
import { type TrackerChange, TrackerFailure, type TrackerIssue } from './contracts.ts'

/**
 * Linear issues through its GraphQL API. The source names the team key (`team: ENG`) and the API key as a reference
 * (`token: secret:LINEAR`), resolved server-side per call and sent only to the endpoint; it never reaches a client.
 */

export type ResolveSecret = (ref: string) => Effect.Effect<Redacted.Redacted<string>, { readonly message: string }>

const defaultEndpoint = 'https://api.linear.app/graphql'

const LinearIssue = Schema.Struct({
  identifier: Schema.String,
  url: Schema.String,
  title: Schema.String,
  description: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
  state: Schema.Struct({ type: Schema.String }),
  labels: Schema.Struct({ nodes: Schema.Array(Schema.Struct({ name: Schema.String })) }),
  comments: Schema.Struct({
    nodes: Schema.Array(
      Schema.Struct({ id: Schema.String, body: Schema.String, createdAt: Schema.String, user: Schema.NullOr(Schema.Struct({ name: Schema.String })) }),
    ),
  }),
  /** Relations pointing at this issue: a `blocks` one means its source blocks this issue. */
  inverseRelations: Schema.Struct({ nodes: Schema.Array(Schema.Struct({ type: Schema.String, issue: Schema.Struct({ identifier: Schema.String }) })) }),
})

const IssuesData = Schema.Struct({
  issues: Schema.Struct({
    pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean, endCursor: Schema.NullOr(Schema.String) }),
    nodes: Schema.Array(LinearIssue),
  }),
})
const StatesData = Schema.Struct({
  issue: Schema.Struct({
    id: Schema.String,
    team: Schema.Struct({ states: Schema.Struct({ nodes: Schema.Array(Schema.Struct({ id: Schema.String, type: Schema.String })) }) }),
  }),
})
const CommentData = Schema.Struct({ commentCreate: Schema.Struct({ comment: Schema.Struct({ id: Schema.String }) }) })
const UpdateData = Schema.Struct({ issueUpdate: Schema.Struct({ success: Schema.Boolean }) })

const envelope = <S extends Schema.Top>(data: S) =>
  Schema.Struct({ data: Schema.optionalKey(Schema.NullOr(data)), errors: Schema.optionalKey(Schema.Array(Schema.Struct({ message: Schema.String }))) })

/** Issues read per source per sync, as for GitHub: a read that stops here says it is not complete. */
const linearReadLimit = 10_000

/**
 * The four documents this tracker sends, exported as they are written so a test validates them against Linear's own SDL
 * (`test/linear-schema.test.ts`) instead of against a copy of them.
 *
 * 25 issues a page: Linear refuses a request above 10,000 points and counts 50 children for each nested list, so one
 * issue here costs about 290 (linear.app/developers/rate-limiting, read 2026-12-26).
 */
export const linearIssuesQuery = `query Issues($team: String!, $after: String) {
  issues(first: 25, after: $after, filter: { team: { key: { eq: $team } } }) {
    pageInfo { hasNextPage endCursor }
    nodes { identifier url title description updatedAt state { type } labels { nodes { name } }
      comments { nodes { id body createdAt user { name } } }
      inverseRelations { nodes { type issue { identifier } } } }
  }
}`
export const linearStatesQuery = `query States($id: String!) { issue(id: $id) { id team { states { nodes { id type } } } } }`
export const linearCommentMutation = `mutation Comment($issueId: String!, $body: String!) { commentCreate(input: { issueId: $issueId, body: $body }) { comment { id } } }`
export const linearUpdateMutation = `mutation Update($id: String!, $stateId: String!) { issueUpdate(id: $id, input: { stateId: $stateId }) { success } }`

/** The `WorkflowState.type` values a reader calls done; the schema documents the full set on the field itself. */
export const linearClosedStateTypes: ReadonlySet<string> = new Set(['completed', 'canceled'])

const toIssue = (issue: typeof LinearIssue.Type): TrackerIssue => ({
  key: issue.identifier,
  url: issue.url,
  title: issue.title,
  body: issue.description ?? '',
  state: linearClosedStateTypes.has(issue.state.type) ? 'closed' : 'open',
  // Linear is the one tracker that says why it closed: `canceled` is won't-do, never done.
  resolution: issue.state.type === 'canceled' ? 'canceled' : issue.state.type === 'completed' ? 'done' : null,
  labels: issue.labels.nodes.map(label => label.name),
  version: issue.updatedAt,
  comments: issue.comments.nodes.map(comment => ({
    id: comment.id,
    author: comment.user?.name ?? 'linear',
    body: comment.body,
    at: Date.parse(comment.createdAt) || 0,
  })),
  blockedBy: issue.inverseRelations.nodes.flatMap(relation => (relation.type === 'blocks' ? [relation.issue.identifier] : [])),
})

export const makeLinearTracker = Effect.fn('linear tracker make')(function* (options: { readonly resolveSecret: ResolveSecret | undefined }) {
  const client = yield* HttpClient.HttpClient

  const call = <S extends Schema.Top>(source: TrackerSource, query: string, variables: Record<string, string | null>, data: S) =>
    Effect.gen(function* () {
      const fail = (message: string, hint: string) => new TrackerFailure({ source: source.id, message, hint })
      if (source.token === undefined)
        return yield* fail('a linear source needs `token`', 'set `token: "secret:LINEAR"` on the source and export the variable it maps to')
      if (options.resolveSecret === undefined)
        return yield* fail(
          'no secret resolver is available in this runtime',
          'run the backlog through the NOTREcode runtime, which resolves secret: references',
        )
      const token = yield* options
        .resolveSecret(source.token)
        .pipe(Effect.mapError(error => fail(error.message, `export the variable ${source.token} maps to, then run backlog.sync again`)))
      const request = HttpClientRequest.post(source.endpoint ?? defaultEndpoint).pipe(
        HttpClientRequest.setHeader('authorization', Redacted.value(token)),
        HttpClientRequest.bodyJsonUnsafe({ query, variables }),
      )
      const response = yield* client
        .execute(request)
        .pipe(Effect.mapError(error => fail(`linear request failed: ${error.message}`, 'check the network and the endpoint, then run backlog.sync again')))
      if (response.status >= 400)
        return yield* fail(
          `linear answered HTTP ${response.status}`,
          response.status === 401 ? 'the API key is invalid or revoked: create a new one under Linear › Settings › API' : 'retry later',
        )
      const body = yield* HttpClientResponse.schemaBodyJson(envelope(data))(response).pipe(
        Effect.mapError(error => fail(`linear answered unexpected JSON: ${error.message}`, 'check that `endpoint` is a Linear GraphQL endpoint')),
      )
      if (body.errors !== undefined && body.errors.length > 0)
        return yield* fail(`linear: ${body.errors.map(error => error.message).join('; ')}`, 'check the team key and the API key permissions')
      if (body.data === undefined || body.data === null) return yield* fail('linear answered without data', 'retry later')

      return body.data
    }).pipe(Effect.withSpan('linear graphql', { attributes: { source: source.id } }))

  const teamOf = (source: TrackerSource) =>
    source.team === undefined
      ? Effect.fail(new TrackerFailure({ source: source.id, message: 'a linear source needs `team`', hint: 'set `team: "ENG"` (the team key) on the source' }))
      : Effect.succeed(source.team)

  const fetch = (source: TrackerSource) =>
    Effect.gen(function* () {
      const team = yield* teamOf(source)
      const nodes: Array<typeof LinearIssue.Type> = []
      let after: string | null = null
      let more = true
      while (more && nodes.length < linearReadLimit) {
        const page: typeof IssuesData.Type = yield* call(source, linearIssuesQuery, { team, after }, IssuesData)
        nodes.push(...page.issues.nodes)
        const next: string | null = page.issues.pageInfo.endCursor
        // A next page without a new cursor cannot be asked for: stop, and `more` keeps the read from counting as complete.
        if (page.issues.pageInfo.hasNextPage && (next === null || next === after)) break
        more = page.issues.pageInfo.hasNextPage
        after = next
      }

      const labels = source.labels ?? []
      return {
        complete: !more && labels.length === 0,
        issues: nodes.filter(issue => labels.every(label => issue.labels.nodes.some(each => each.name === label))).map(toIssue),
      }
    })

  const push = (source: TrackerSource, key: string, change: TrackerChange) =>
    Effect.gen(function* () {
      if (change._tag === 'Create' || change._tag === 'Update')
        return yield* new TrackerFailure({
          source: source.id,
          message: `the linear tracker cannot ${change._tag === 'Create' ? 'create' : 'update'} issues yet`,
          hint: 'the Linear adapter lands with plans/work/workstream-backends.md B5; sync to GitHub Issues for now',
        })
      if (change._tag === 'Comment') {
        const data = yield* call(source, linearCommentMutation, { issueId: key, body: change.body }, CommentData)
        return { externalId: data.commentCreate.comment.id }
      }
      const states = yield* call(source, linearStatesQuery, { id: key }, StatesData)
      const wanted = change.state === 'closed' ? ['completed'] : ['unstarted', 'started', 'backlog']
      const target = states.issue.team.states.nodes.find(state => wanted.includes(state.type))
      if (target === undefined)
        return yield* new TrackerFailure({
          source: source.id,
          message: `the team has no ${wanted.join('/')} state`,
          hint: 'add a workflow state of that type to the Linear team',
        })
      if (change.comment !== null) yield* call(source, linearCommentMutation, { issueId: key, body: change.comment }, CommentData)
      const update = yield* call(source, linearUpdateMutation, { id: states.issue.id, stateId: target.id }, UpdateData)
      // `success: false` is Linear refusing the transition (permissions, a workflow rule): not a push.
      if (!update.issueUpdate.success)
        return yield* new TrackerFailure({
          source: source.id,
          message: `linear rejected the state change of ${key} to ${target.type}`,
          hint: `check that the API key may move ${key} in its team and that no workflow rule blocks it, then run backlog.sync again`,
        })

      return { externalId: null }
    })

  return { fetch, push }
})
