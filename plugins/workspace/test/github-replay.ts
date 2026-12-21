import { Effect, Option, Schema } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientResponse } from 'effect/http'

/** One recorded HTTP response: what the fixture captured, replayed verbatim through an in-process transport. */
export const RecordedResponse = Schema.Struct({
  status: Schema.Int,
  headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  body: Schema.Unknown,
})
export type RecordedResponse = typeof RecordedResponse.Type

/** What a POST asks GitHub to create, decoded once so a test compares fields, not raw JSON. */
const PostedPull = Schema.Struct({ title: Schema.String, body: Schema.String, head: Schema.String, base: Schema.String })
const decodePosted = Schema.decodeUnknownSync(Schema.fromJsonString(PostedPull))

/** The recorded pull request payloads the GitHub tests replay (test/fixtures/github-pulls.json). */
export const GitHubPullsFixture = Schema.Struct({
  provenance: Schema.String,
  listEmpty: RecordedResponse,
  list: RecordedResponse,
  create: RecordedResponse,
  rateLimited: RecordedResponse,
  redirected: RecordedResponse,
})
export type GitHubPullsFixture = typeof GitHubPullsFixture.Type

/** The fixture is external data, so it is decoded once here and the tests take the decoded shape. */
export const decodeGitHubPulls = Schema.decodeUnknownSync(Schema.fromJsonString(GitHubPullsFixture))

/**
 * A transport that answers from the recorded fixture instead of the network: GET is the repository pull requests and
 * POST is the creation, as GitHub does. It starts empty and reports the created pull request afterwards, which is what
 * makes a second open see the first one. Every request is recorded so a test can prove the order and the URL.
 */
export const replayGitHub = (fixture: GitHubPullsFixture, options: { readonly rateLimited?: boolean; readonly redirected?: boolean } = {}) => {
  const requests: Array<string> = []
  /** The fetch options each request arrived with, so a test can prove a redirect is refused. */
  const redirects: Array<string | undefined> = []
  /** The JSON each POST sent, so a test can prove what the pull request carried. */
  const posted: Array<typeof PostedPull.Type> = []
  let created = false
  const answer = (method: string): RecordedResponse => {
    if (options.rateLimited === true) return fixture.rateLimited
    if (options.redirected === true) return fixture.redirected
    if (method === 'POST') {
      created = true
      return fixture.create
    }
    return created ? fixture.list : fixture.listEmpty
  }
  const client = HttpClient.make(request =>
    Effect.gen(function* () {
      const init = yield* Effect.serviceOption(FetchHttpClient.RequestInit)

      requests.push(request.method + ' ' + request.url)
      redirects.push(Option.isSome(init) ? init.value.redirect : undefined)
      if (request.method === 'POST' && request.body._tag === 'Uint8Array') posted.push(decodePosted(new TextDecoder().decode(request.body.body)))
      const recorded = answer(request.method)
      return HttpClientResponse.fromWeb(request, new Response(JSON.stringify(recorded.body), { status: recorded.status, headers: recorded.headers ?? {} }))
    }),
  )
  return { client, requests, redirects, posted }
}
