import { DateTime, Duration, Effect, Exit, Option, Redacted, Schema } from 'effect'
import { ForgeRateLimit } from '../../domain/forge-rate-limit.ts'
import type { ForgeHost } from '../../domain/forge-repository.ts'
import { GitHubAuthUnavailable, GitHubRequestFailed } from './github-port.ts'
import type {
  GitHubGraphqlResponse,
  GitHubGraphqlVariables,
  GitHubMarkdownRequest,
  GitHubPort,
  GitHubPortError,
  GitHubRawRequest,
  GitHubRawResponse,
  GitHubRestRequest,
  GitHubRestResponse,
} from './github-port.ts'

export interface GitHubHttpPortOptions {
  readonly host: ForgeHost
  readonly fetch: typeof globalThis.fetch
  readonly readToken: Effect.Effect<Redacted.Redacted<string>, GitHubPortError>
}

/** `api.github.com` for github.com; `<host>/api/graphql` and `<host>/api/v3` for a GitHub Enterprise Server host. */
const gitHubApiRootsOf = (host: ForgeHost) =>
  host === 'github.com'
    ? { graphql: 'https://api.github.com/graphql', rest: 'https://api.github.com' }
    : { graphql: `https://${host}/api/graphql`, rest: `https://${host}/api/v3` }

const GitHubGraphqlEnvelope = Schema.Struct({
  data: Schema.optionalKey(Schema.Json),
  errors: Schema.optionalKey(Schema.Array(Schema.Struct({ message: Schema.String, type: Schema.optionalKey(Schema.String) }))),
})

const decodeJsonBody = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))
const decodeGraphqlEnvelope = Schema.decodeUnknownEffect(GitHubGraphqlEnvelope)
const decodeRefusal = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ message: Schema.String })))
const decodeViewer = Schema.decodeUnknownEffect(Schema.Struct({ viewer: Schema.Struct({ login: Schema.String }) }))

const GITHUB_RAW_TIME_LIMIT = Duration.seconds(15)
const MAX_RAW_REDIRECTS = 3
const MAX_RAW_ERROR_BYTES = 4096

const isRedirectStatus = (status: number): boolean => [301, 302, 303, 307, 308].includes(status)

const discardBody = (response: Response): void => void response.body?.cancel().catch(() => undefined)

const readBytesWithinLimit = async (body: ReadableStream<Uint8Array> | null, limit: number): Promise<Uint8Array | null> => {
  if (body === null) {
    return new Uint8Array(0)
  }
  const reader = body.getReader()
  const chunks: Array<Uint8Array> = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) {
      break
    }
    size += value.byteLength
    if (size > limit) {
      void reader.cancel().catch(() => undefined)
      return null
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

const rateLimitFromHeaders = (host: ForgeHost, headers: Headers): Option.Option<ForgeRateLimit> => {
  const limit = Number(headers.get('x-ratelimit-limit') ?? Number.NaN)
  const remaining = Number(headers.get('x-ratelimit-remaining') ?? Number.NaN)
  const resetSeconds = Number(headers.get('x-ratelimit-reset') ?? Number.NaN)
  if (![limit, remaining, resetSeconds].every(Number.isInteger)) {
    return Option.none()
  }
  return Option.some(
    ForgeRateLimit.make({
      host,
      resource: headers.get('x-ratelimit-resource') ?? 'core',
      limit,
      remaining,
      resetAt: DateTime.makeUnsafe(resetSeconds * 1000),
    }),
  )
}

export const makeGitHubHttpPort = Effect.fnUntraced(function* (options: GitHubHttpPortOptions) {
  const { host } = options
  const roots = gitHubApiRootsOf(host)
  const [heldToken, forgetToken] = yield* Effect.cachedInvalidateWithTTL(options.readToken, exit => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero))

  const send = (url: string, method: string, body: typeof Schema.Json.Type | undefined, token: Redacted.Redacted<string>) =>
    Effect.tryPromise({
      try: signal =>
        options.fetch(url, {
          method,
          signal,
          headers: {
            authorization: `bearer ${Redacted.value(token)}`,
            accept: 'application/vnd.github+json',
            'content-type': 'application/json',
            'user-agent': 'pr-cockpit',
          },
          body: body === undefined ? null : JSON.stringify(body),
        }),
      catch: cause => new GitHubRequestFailed({ host, status: null, message: `GitHub request failed: ${method} ${url}: ${String(cause)}` }),
    })

  const sendAsViewer = Effect.fnUntraced(function* (url: string, method: string, body: typeof Schema.Json.Type | undefined) {
    const response = yield* send(url, method, body, yield* heldToken)
    if (response.status !== 401) {
      return response
    }
    yield* forgetToken
    const retried = yield* send(url, method, body, yield* heldToken)
    if (retried.status === 401) {
      yield* forgetToken
      return yield* new GitHubAuthUnavailable({ host, reason: 'signed-out', message: `GitHub rejected the gh token for ${host}` })
    }

    return retried
  })

  const readJsonBody = Effect.fnUntraced(function* (response: Response, what: string) {
    const text = yield* Effect.tryPromise({
      try: () => response.text(),
      catch: cause => new GitHubRequestFailed({ host, status: response.status, message: `GitHub answer unreadable: ${what}: ${String(cause)}` }),
    })
    if (!response.ok) {
      return yield* new GitHubRequestFailed({
        host,
        status: response.status,
        message: `GitHub request failed: ${what} answered ${response.status}: ${text.slice(0, 300)}`,
        ...Option.match(decodeRefusal(text), { onNone: () => ({}), onSome: ({ message }) => ({ refusal: message }) }),
      })
    }
    if (text.trim() === '') {
      return null
    }
    return yield* decodeJsonBody(text).pipe(
      Effect.mapError(() => new GitHubRequestFailed({ host, status: response.status, message: `GitHub answer unreadable: ${what} is not JSON` })),
    )
  })

  const graphql = Effect.fn('github port graphql')(function* (query: string, variables: GitHubGraphqlVariables) {
    const response = yield* sendAsViewer(roots.graphql, 'POST', { query, variables })
    const envelope = yield* readJsonBody(response, 'graphql').pipe(
      Effect.flatMap(decodeGraphqlEnvelope),
      Effect.catchTag('SchemaError', () =>
        Effect.fail(new GitHubRequestFailed({ host, status: response.status, message: 'GitHub answer unreadable: not a GraphQL answer' })),
      ),
    )

    const answer: GitHubGraphqlResponse = {
      data: envelope.data ?? null,
      errors: (envelope.errors ?? []).map(error => ({ message: error.message, type: error.type })),
      rateLimit: rateLimitFromHeaders(host, response.headers),
    }
    return answer
  })

  const rest = Effect.fn('github port rest')(function* (request: GitHubRestRequest) {
    const response = yield* sendAsViewer(`${roots.rest}${request.path}`, request.method, request.body)
    const body = yield* readJsonBody(response, `${request.method} ${request.path}`)

    const answer: GitHubRestResponse = { status: response.status, body, rateLimit: rateLimitFromHeaders(host, response.headers) }
    return answer
  })

  const markdown = Effect.fn('github port markdown')(function* (request: GitHubMarkdownRequest) {
    const response = yield* sendAsViewer(`${roots.rest}/markdown`, 'POST', { text: request.text, mode: request.mode, context: request.context })
    const html = yield* Effect.tryPromise({
      try: () => response.text(),
      catch: cause => new GitHubRequestFailed({ host, status: response.status, message: `GitHub answer unreadable: POST /markdown: ${String(cause)}` }),
    })
    if (!response.ok) {
      return yield* new GitHubRequestFailed({
        host,
        status: response.status,
        message: `GitHub request failed: POST /markdown answered ${response.status}: ${html.slice(0, 300)}`,
        ...Option.match(decodeRefusal(html), { onNone: () => ({}), onSome: ({ message }) => ({ refusal: message }) }),
      })
    }

    return html
  })

  const restOrigin = new URL(roots.rest).origin

  type RawAttempt =
    | { readonly _tag: 'Answer'; readonly answer: GitHubRawResponse }
    | { readonly _tag: 'Unauthorized' }
    | { readonly _tag: 'Failed'; readonly error: GitHubRequestFailed }

  const sendRaw = (request: GitHubRawRequest, token: Redacted.Redacted<string>): Effect.Effect<RawAttempt, never> =>
    Effect.tryPromise({
      try: async (signal): Promise<RawAttempt> => {
        let url = new URL(`${roots.rest}${request.path}`)
        let response: Response
        for (let redirects = 0; ; redirects += 1) {
          const headers = { accept: request.accept, 'user-agent': 'pr-cockpit' }
          response = await options.fetch(url.href, {
            method: 'GET',
            signal,
            headers: url.origin === restOrigin ? { ...headers, authorization: `bearer ${Redacted.value(token)}` } : headers,
            redirect: 'manual',
            credentials: 'omit',
          })
          if (!isRedirectStatus(response.status)) {
            break
          }
          discardBody(response)
          if (redirects >= MAX_RAW_REDIRECTS) {
            return {
              _tag: 'Failed',
              error: new GitHubRequestFailed({
                host,
                status: response.status,
                kind: 'redirects',
                message: `GitHub raw request failed: GET ${request.path} redirected too many times`,
              }),
            }
          }
          const location = response.headers.get('location')
          if (location === null) {
            return {
              _tag: 'Failed',
              error: new GitHubRequestFailed({
                host,
                status: response.status,
                kind: 'redirects',
                message: `GitHub raw request failed: GET ${request.path} redirected without a location`,
              }),
            }
          }
          let next: URL
          try {
            next = new URL(location, url)
          } catch {
            return {
              _tag: 'Failed',
              error: new GitHubRequestFailed({
                host,
                status: response.status,
                kind: 'redirects',
                message: `GitHub raw request failed: GET ${request.path} redirected to an invalid address`,
              }),
            }
          }
          if (next.protocol !== 'https:' || next.username !== '' || next.password !== '') {
            return {
              _tag: 'Failed',
              error: new GitHubRequestFailed({
                host,
                status: response.status,
                kind: 'redirects',
                message: `GitHub raw request failed: GET ${request.path} redirected to a refused address`,
              }),
            }
          }
          url = next
        }
        const rateLimit = rateLimitFromHeaders(host, response.headers)
        if (response.status === 401) {
          discardBody(response)
          if (url.origin === restOrigin) {
            return { _tag: 'Unauthorized' }
          }
          return {
            _tag: 'Failed',
            error: new GitHubRequestFailed({
              host,
              status: 401,
              message: `GitHub raw request failed: GET ${request.path} answered 401`,
            }),
          }
        }
        if (response.status !== 200) {
          const errorBytes = await readBytesWithinLimit(response.body, MAX_RAW_ERROR_BYTES)
          const text = errorBytes === null ? '' : new TextDecoder().decode(errorBytes)
          return {
            _tag: 'Failed',
            error: new GitHubRequestFailed({
              host,
              status: response.status,
              message: `GitHub raw request failed: GET ${request.path} answered ${response.status}${text.trim() === '' ? '' : `: ${text.slice(0, 300)}`}`,
              ...Option.match(decodeRefusal(text), { onNone: () => ({}), onSome: ({ message }) => ({ refusal: message }) }),
            }),
          }
        }
        const announced = Number(response.headers.get('content-length') ?? Number.NaN)
        if (Number.isFinite(announced) && announced > request.maxBytes) {
          discardBody(response)
          return { _tag: 'Answer', answer: { body: { _tag: 'OverLimit' }, rateLimit } }
        }
        const bytes = await readBytesWithinLimit(response.body, request.maxBytes)
        return { _tag: 'Answer', answer: { body: bytes === null ? { _tag: 'OverLimit' } : { _tag: 'Read', bytes }, rateLimit } }
      },
      catch: cause =>
        new GitHubRequestFailed({ host, status: null, kind: 'network', message: `GitHub raw request failed: GET ${request.path}: ${String(cause)}` }),
    }).pipe(Effect.catch(error => Effect.succeed<RawAttempt>({ _tag: 'Failed', error })))

  const raw = Effect.fn('github port raw')(function* (request: GitHubRawRequest) {
    const readToken = function* () {
      const first = yield* sendRaw(request, yield* heldToken)
      let outcome = first
      if (first._tag === 'Unauthorized') {
        yield* forgetToken
        outcome = yield* sendRaw(request, yield* heldToken)
      }
      if (outcome._tag === 'Unauthorized') {
        yield* forgetToken
        return yield* new GitHubAuthUnavailable({ host, reason: 'signed-out', message: `GitHub rejected the gh token for ${host}` })
      }
      if (outcome._tag === 'Failed') {
        return yield* outcome.error
      }

      return outcome.answer
    }
    return yield* Effect.gen(readToken).pipe(
      Effect.timeoutOrElse({
        duration: GITHUB_RAW_TIME_LIMIT,
        orElse: () =>
          Effect.fail(
            new GitHubRequestFailed({
              host,
              status: null,
              kind: 'time',
              message: `GitHub raw request timed out: GET ${request.path}`,
            }),
          ),
      }),
    )
  })

  const viewerLogin = Effect.gen(function* () {
    const response = yield* graphql('query PrCockpitViewer { viewer { login } }', {})
    const decoded = yield* decodeViewer(response.data).pipe(
      Effect.mapError(
        () => new GitHubRequestFailed({ host, status: null, message: `GitHub viewer unreadable: ${response.errors[0]?.message ?? 'no viewer in the answer'}` }),
      ),
    )

    return decoded.viewer.login
  }).pipe(Effect.withSpan('github port viewer login'))

  const port: GitHubPort = { host, graphql, rest, raw, markdown, viewerLogin }
  return port
})
