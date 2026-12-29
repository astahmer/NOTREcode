import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect, Fiber, Redacted } from 'effect'
import { TestClock } from 'effect/testing'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { makeGitHubHttpPort } from '../../../src/server/github/github-http-port.ts'
import { GitHubAuthUnavailable } from '../../../src/server/github/github-port.ts'

interface SeenRequest {
  readonly url: string
  readonly method: string
  readonly authorization: string | null
  readonly body: unknown
}

const makeScriptedFetch = (responses: ReadonlyArray<() => Response>) => {
  const seen: Array<SeenRequest> = []
  let next = 0
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const headers = new Headers(init?.headers)
    seen.push({
      url: String(input),
      method: init?.method ?? 'GET',
      authorization: headers.get('authorization'),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
    })
    const respond = responses[next] ?? (() => Response.json({ message: 'no scripted response left' }, { status: 500 }))
    next += 1
    return respond()
  }
  return { fetch, seen: () => [...seen] }
}

const makeCountingTokenSource = () => {
  let reads = 0
  return {
    readToken: Effect.sync(() => {
      reads += 1
      return Redacted.make(`token-${reads}`)
    }),
    reads: () => reads,
  }
}

const rateLimitHeaders = { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '4990', 'x-ratelimit-reset': '1797163200', 'x-ratelimit-resource': 'graphql' }

const host = ForgeHost.make('github.com')

const unauthorized = () => Response.json({ message: 'Bad credentials' }, { status: 401 })

describe('makeGitHubHttpPort', () => {
  it.effect("posts a GraphQL query with the viewer's token and reads the data and the rate limit", () =>
    Effect.gen(function* () {
      const scripted = makeScriptedFetch([() => Response.json({ data: { viewer: { login: 'ada' } } }, { headers: rateLimitHeaders })])
      const tokens = makeCountingTokenSource()
      const port = yield* makeGitHubHttpPort({ host, fetch: scripted.fetch, readToken: tokens.readToken })

      const response = yield* port.graphql('query { viewer { login } }', { first: 1 })

      expect(response.data).toEqual({ viewer: { login: 'ada' } })
      expect(response.errors).toEqual([])
      expect(response.rateLimit._tag === 'Some' ? { ...response.rateLimit.value, resetAt: response.rateLimit.value.resetAt.epochMilliseconds } : null).toEqual({
        host: 'github.com',
        resource: 'graphql',
        limit: 5000,
        remaining: 4990,
        resetAt: 1_797_163_200_000,
      })
      expect(scripted.seen()).toEqual([
        {
          url: 'https://api.github.com/graphql',
          method: 'POST',
          authorization: 'bearer token-1',
          body: { query: 'query { viewer { login } }', variables: { first: 1 } },
        },
      ])
    }),
  )

  it.effect('reads the token once and keeps it for later calls', () =>
    Effect.gen(function* () {
      const scripted = makeScriptedFetch([() => Response.json({ data: {} }), () => Response.json({ data: {} })])
      const tokens = makeCountingTokenSource()
      const port = yield* makeGitHubHttpPort({ host, fetch: scripted.fetch, readToken: tokens.readToken })

      yield* port.graphql('query { a }', {})
      yield* port.graphql('query { b }', {})

      expect(tokens.reads()).toBe(1)
    }),
  )

  it.effect('reads the token again once when GitHub rejects it, and retries with the new one', () =>
    Effect.gen(function* () {
      const scripted = makeScriptedFetch([() => Response.json({ message: 'Bad credentials' }, { status: 401 }), () => Response.json({ data: { ok: true } })])
      const tokens = makeCountingTokenSource()
      const port = yield* makeGitHubHttpPort({ host, fetch: scripted.fetch, readToken: tokens.readToken })

      const response = yield* port.graphql('query { ok }', {})

      expect(response.data).toEqual({ ok: true })
      expect(scripted.seen().map(request => request.authorization)).toEqual(['bearer token-1', 'bearer token-2'])
    }),
  )

  it.effect('reports signed-out when the new token is rejected too, without the token in the error', () =>
    Effect.gen(function* () {
      const scripted = makeScriptedFetch([unauthorized, unauthorized, unauthorized])
      const tokens = makeCountingTokenSource()
      const port = yield* makeGitHubHttpPort({ host, fetch: scripted.fetch, readToken: tokens.readToken })

      const error = yield* Effect.flip(port.graphql('query { ok }', {}))

      expect(error).toMatchObject({ _tag: 'GitHubAuthUnavailable', reason: 'signed-out' })
      expect(tokens.reads()).toBe(2)
      expect(JSON.stringify(error)).not.toContain('token-')
    }),
  )

  it.effect('passes on a token source that cannot read a token', () =>
    Effect.gen(function* () {
      const scripted = makeScriptedFetch([])
      const port = yield* makeGitHubHttpPort({
        host,
        fetch: scripted.fetch,
        readToken: Effect.fail(new GitHubAuthUnavailable({ host, reason: 'cli-missing', message: 'GitHub CLI not installed' })),
      })

      const error = yield* Effect.flip(port.viewerLogin)

      expect(error).toMatchObject({ _tag: 'GitHubAuthUnavailable', reason: 'cli-missing' })
      expect(scripted.seen()).toEqual([])
    }),
  )

  it.effect('reports a server error with its status', () =>
    Effect.gen(function* () {
      const scripted = makeScriptedFetch([() => new Response('upstream down', { status: 502 })])
      const port = yield* makeGitHubHttpPort({ host, fetch: scripted.fetch, readToken: makeCountingTokenSource().readToken })

      const error = yield* Effect.flip(port.graphql('query { ok }', {}))

      expect(error).toMatchObject({ _tag: 'GitHubRequestFailed', status: 502 })
    }),
  )

  it.effect('reads the viewer login, and calls REST under the API root', () =>
    Effect.gen(function* () {
      const scripted = makeScriptedFetch([() => Response.json({ data: { viewer: { login: 'ada' } } }), () => Response.json({ merged: true }, { status: 200 })])
      const port = yield* makeGitHubHttpPort({ host, fetch: scripted.fetch, readToken: makeCountingTokenSource().readToken })

      expect(yield* port.viewerLogin).toBe('ada')
      const merged = yield* port.rest({ method: 'PUT', path: '/repos/octo-org/octo-repo/pulls/1/merge', body: { merge_method: 'squash' } })

      expect(merged).toMatchObject({ status: 200, body: { merged: true } })
      expect(scripted.seen()[1]).toMatchObject({
        url: 'https://api.github.com/repos/octo-org/octo-repo/pulls/1/merge',
        method: 'PUT',
        body: { merge_method: 'squash' },
      })
    }),
  )

  it.effect('posts markdown to render the address of an unsent image and reads the HTML answer', () =>
    Effect.gen(function* () {
      const html = '<p><img src="https://camo.githubusercontent.com/a1/a1"></p>'
      const scripted = makeScriptedFetch([() => new Response(html, { status: 200, headers: { 'content-type': 'text/html' } })])
      const port = yield* makeGitHubHttpPort({ host, fetch: scripted.fetch, readToken: makeCountingTokenSource().readToken })

      expect(yield* port.markdown({ text: '![](<https://example.com/a (1).png>)', mode: 'gfm', context: 'octo-org/octo-repo' })).toBe(html)
      expect(scripted.seen()).toEqual([
        {
          url: 'https://api.github.com/markdown',
          method: 'POST',
          authorization: 'bearer token-1',
          body: { text: '![](<https://example.com/a (1).png>)', mode: 'gfm', context: 'octo-org/octo-repo' },
        },
      ])
    }),
  )

  it.effect('reports why markdown rendering failed, with its refusal and status and no token', () =>
    Effect.gen(function* () {
      const scripted = makeScriptedFetch([() => Response.json({ message: 'markdown is disabled' }, { status: 403 })])
      const port = yield* makeGitHubHttpPort({ host, fetch: scripted.fetch, readToken: makeCountingTokenSource().readToken })

      const error = yield* Effect.flip(port.markdown({ text: '![](<https://example.com/a.png>)', mode: 'gfm', context: 'octo-org/octo-repo' }))
      expect(error).toMatchObject({ _tag: 'GitHubRequestFailed', status: 403, refusal: 'markdown is disabled' })
      expect(JSON.stringify(error)).not.toContain('token-')
    }),
  )

  it.effect('calls a GitHub Enterprise host under its own /api path', () =>
    Effect.gen(function* () {
      const scripted = makeScriptedFetch([() => Response.json({ data: {} })])
      const port = yield* makeGitHubHttpPort({
        host: ForgeHost.make('github.example.com'),
        fetch: scripted.fetch,
        readToken: makeCountingTokenSource().readToken,
      })

      yield* port.graphql('query { ok }', {})

      expect(scripted.seen()[0]?.url).toBe('https://github.example.com/api/graphql')
    }),
  )
})

interface RawSeenRequest {
  readonly url: string
  readonly method: string
  readonly accept: string | null
  readonly authorization: string | null
  readonly redirect: string
  readonly credentials: string
}

const makeRawFetch = (respond: (url: string) => Response | Promise<Response>) => {
  const seen: Array<RawSeenRequest> = []
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const headers = new Headers(init?.headers)
    seen.push({
      url: String(input),
      method: init?.method ?? 'GET',
      accept: headers.get('accept'),
      authorization: headers.get('authorization'),
      redirect: String(init?.redirect),
      credentials: String(init?.credentials),
    })
    return await respond(String(input))
  }
  return { fetch, seen }
}

const rawRequest = { path: '/repos/octo-org/octo-repo/contents/a.png?ref=abc', accept: 'application/vnd.github.raw+json', maxBytes: 1024 }

describe('GitHubPort.raw', () => {
  it.effect('reads raw bytes with the viewer token and the raw media type', () =>
    Effect.gen(function* () {
      const bytes = new Uint8Array([1, 2, 3, 4])
      const scripted = makeRawFetch(
        () => new Response(bytes, { headers: { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '4990', 'x-ratelimit-reset': '1797163200' } }),
      )
      const port = yield* makeGitHubHttpPort({ host, fetch: scripted.fetch, readToken: makeCountingTokenSource().readToken })

      const answer = yield* port.raw(rawRequest)

      expect(answer.body).toEqual({ _tag: 'Read', bytes })
      expect(answer.rateLimit._tag).toBe('Some')
      expect(scripted.seen).toEqual([
        {
          url: 'https://api.github.com/repos/octo-org/octo-repo/contents/a.png?ref=abc',
          method: 'GET',
          accept: 'application/vnd.github.raw+json',
          authorization: 'bearer token-1',
          redirect: 'manual',
          credentials: 'omit',
        },
      ])
    }),
  )

  it.effect('does not carry the token to another host on a redirect, and keeps it on the same host', () =>
    Effect.gen(function* () {
      const bytes = new Uint8Array([5])
      const scripted = makeRawFetch(url =>
        url === 'https://api.github.com/repos/octo-org/octo-repo/contents/a.png?ref=abc'
          ? new Response(null, { status: 302, headers: { location: 'https://other.example/raw' } })
          : url === 'https://other.example/raw'
            ? new Response(null, { status: 302, headers: { location: 'https://api.github.com/final' } })
            : new Response(bytes),
      )
      const port = yield* makeGitHubHttpPort({ host, fetch: scripted.fetch, readToken: makeCountingTokenSource().readToken })

      expect((yield* port.raw(rawRequest)).body).toEqual({ _tag: 'Read', bytes })
      expect(scripted.seen.map(request => [request.url, request.authorization])).toEqual([
        ['https://api.github.com/repos/octo-org/octo-repo/contents/a.png?ref=abc', 'bearer token-1'],
        ['https://other.example/raw', null],
        ['https://api.github.com/final', 'bearer token-1'],
      ])
    }),
  )

  it.effect('gives up after too many redirects and refuses a redirect off https', () =>
    Effect.gen(function* () {
      const endless = makeRawFetch(() => new Response(null, { status: 302, headers: { location: '/again' } }))
      const looping = yield* makeGitHubHttpPort({ host, fetch: endless.fetch, readToken: makeCountingTokenSource().readToken })
      const loopError = yield* Effect.flip(looping.raw(rawRequest))
      expect(loopError).toMatchObject({ _tag: 'GitHubRequestFailed', status: 302, kind: 'redirects' })
      expect(endless.seen).toHaveLength(4)

      const insecure = makeRawFetch(() => new Response(null, { status: 302, headers: { location: 'http://other.example/raw' } }))
      const refused = yield* makeGitHubHttpPort({ host, fetch: insecure.fetch, readToken: makeCountingTokenSource().readToken })
      const insecureError = yield* Effect.flip(refused.raw(rawRequest))
      expect(insecureError).toMatchObject({ _tag: 'GitHubRequestFailed', status: 302, kind: 'redirects' })
      expect(insecure.seen).toHaveLength(1)
    }),
  )

  it.effect('answers a 401 from a redirected host as a plain failure without reading the token again', () =>
    Effect.gen(function* () {
      const tokens = makeCountingTokenSource()
      const scripted = makeRawFetch(url =>
        url === 'https://api.github.com/repos/octo-org/octo-repo/contents/a.png?ref=abc'
          ? new Response(null, { status: 302, headers: { location: 'https://other.example/protected' } })
          : Response.json({ message: 'Unauthorized' }, { status: 401 }),
      )
      const port = yield* makeGitHubHttpPort({ host, fetch: scripted.fetch, readToken: tokens.readToken })

      const error = yield* Effect.flip(port.raw(rawRequest))

      expect(error).toMatchObject({ _tag: 'GitHubRequestFailed', status: 401 })
      expect(tokens.reads()).toBe(1)
      expect(scripted.seen.map(request => [request.url, request.authorization])).toEqual([
        ['https://api.github.com/repos/octo-org/octo-repo/contents/a.png?ref=abc', 'bearer token-1'],
        ['https://other.example/protected', null],
      ])
    }),
  )

  it.effect('stops reading past the byte limit without loading the rest, even when the length lies', () =>
    Effect.gen(function* () {
      for (const headers of [{}, { 'content-length': '33' }]) {
        let sent = 0
        let cancelled = false
        const endless = new ReadableStream<Uint8Array>({
          pull: controller => {
            sent += 1
            controller.enqueue(new Uint8Array(1024 * 1024))
          },
          cancel: () => {
            cancelled = true
          },
        })
        const scripted = makeRawFetch(() => new Response(endless, { headers }))
        const port = yield* makeGitHubHttpPort({ host, fetch: scripted.fetch, readToken: makeCountingTokenSource().readToken })

        const answer = yield* port.raw({ ...rawRequest, maxBytes: 2 * 1024 * 1024 })

        expect(answer.body).toEqual({ _tag: 'OverLimit' })
        expect(cancelled).toBe(true)
        expect(sent).toBeLessThan(5)
      }
    }),
  )

  it.effect('reports a HTTP failure with its status and refusal, and retries once with a fresh token on 401', () =>
    Effect.gen(function* () {
      const notFound = makeRawFetch(() => Response.json({ message: 'Not Found' }, { status: 404 }))
      const missing = yield* makeGitHubHttpPort({ host, fetch: notFound.fetch, readToken: makeCountingTokenSource().readToken })
      const error = yield* Effect.flip(missing.raw(rawRequest))
      expect(error).toMatchObject({ _tag: 'GitHubRequestFailed', status: 404, refusal: 'Not Found' })
      expect(JSON.stringify(error)).not.toContain('token-')

      const tokens = makeCountingTokenSource()
      let calls = 0
      const unauthorizedThenBytes = makeRawFetch(() => {
        calls += 1
        return calls === 1 ? Response.json({ message: 'Bad credentials' }, { status: 401 }) : new Response(new Uint8Array([7]))
      })
      const refreshed = yield* makeGitHubHttpPort({ host, fetch: unauthorizedThenBytes.fetch, readToken: tokens.readToken })
      expect((yield* refreshed.raw(rawRequest)).body).toEqual({ _tag: 'Read', bytes: new Uint8Array([7]) })
      expect(tokens.reads()).toBe(2)
    }),
  )

  it.effect('gives up after 15 seconds and stops the request', () =>
    Effect.gen(function* () {
      const aborted: Array<boolean> = []
      const scripted = makeRawFetch(
        () =>
          new Promise<Response>((_resolve, _reject) => {
            aborted.push(false)
          }),
      )
      const fetchWithAbort: typeof globalThis.fetch = (input, init) => {
        init?.signal?.addEventListener('abort', () => {
          aborted[aborted.length - 1] = true
        })
        return scripted.fetch(input, init)
      }
      const port = yield* makeGitHubHttpPort({ host, fetch: fetchWithAbort, readToken: makeCountingTokenSource().readToken })
      const running = yield* Effect.forkChild(port.raw(rawRequest))
      yield* TestClock.adjust('14 seconds')
      expect(aborted).toEqual([false])
      yield* TestClock.adjust('1 second')
      const error = yield* Effect.flip(Fiber.join(running))
      expect(error).toMatchObject({ _tag: 'GitHubRequestFailed', status: null, kind: 'time' })
      expect(error.message).toContain('timed out')
      expect(aborted).toEqual([true])
    }),
  )
})
