import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect, Fiber, Redacted } from 'effect'
import { TestClock } from 'effect/testing'
import { IMAGE_BYTE_LIMIT } from '../../../src/domain/pull-request-image.ts'
import type { PullRequestFileStatus } from '../../../src/domain/pull-request-files.ts'
import type { ShownDiff } from '../../../src/domain/shown-diff.ts'
import { makePng } from '../../support/image-fixtures.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { makeReplayingGitHubPort } from '../../support/replaying-github-port.ts'
import type { RawReplay, RestReplay } from '../../support/replaying-github-port.ts'
import { GitHubRequestFailed } from '../../../src/server/github/github-port.ts'
import type { GitHubPortError, GitHubRawRequest } from '../../../src/server/github/github-port.ts'
import { makeGitHubHttpPort } from '../../../src/server/github/github-http-port.ts'
import { CHANGED_IMAGE_SIDE_TIME_LIMIT } from '../../../src/server/github/github-changed-image.ts'
import { makeGitHubStrategy } from '../../../src/server/github/github-strategy.ts'

const target = makePullRequestTarget(7)
const baseSha = 'a'.repeat(40)
const headSha = 'b'.repeat(40)
const passengerSha = 'd'.repeat(40)
const mergeBaseSha = 'c'.repeat(40)
const pngBefore = makePng(24, 16)
const pngAfter = makePng(32, 20)
const pngOther = makePng(40, 30)
const text = (value: string) => new TextEncoder().encode(value)
const lfsPointer = text('version https://git-lfs.github.com/spec/v1\noid sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\nsize 42\n')
const unsafeSvg = text('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
const safeSvg = text('<svg xmlns="http://www.w3.org/2000/svg" width="24" height="16"><rect width="24" height="16" fill="red"/></svg>')

const failure = (host: typeof target.host, status: number | null = null, kind?: GitHubRequestFailed['kind']): GitHubPortError =>
  status === null
    ? new GitHubRequestFailed({ host, status: null, message: 'Replaying GitHub port failed', ...(kind === undefined ? null : { kind }) })
    : new GitHubRequestFailed({ host, status, message: `answered ${status}`, ...(kind === undefined ? null : { kind }) })

const rawBytes = (bytes: Uint8Array): RawReplay => ({ _tag: 'Answer', body: { _tag: 'Read', bytes } })

const rawOverLimit: RawReplay = { _tag: 'Answer', body: { _tag: 'OverLimit' } }

const rawKey = (request: GitHubRawRequest, repository = 'octo-org/octo-repo') => {
  const url = new URL(request.path, 'https://api.github.com')
  const encoded = url.pathname.slice(`/repos/${repository}/contents/`.length)
  return { ref: url.searchParams.get('ref'), path: encoded.split('/').map(decodeURIComponent).join('/') }
}

const image = (bytes: Uint8Array, mediaType: 'image/png' | 'image/svg+xml' = 'image/png') =>
  ({ _tag: 'Image', mediaType, bytes, byteSize: bytes.byteLength }) as const

const absent = { _tag: 'Absent' } as const
const unavailable = (reason: string) => ({ _tag: 'Unavailable', reason }) as const

const modified = (overrides: { readonly path?: string; readonly previousPath?: string | null } = {}) => ({
  path: overrides.path ?? 'assets/logo.png',
  previousPath: overrides.previousPath ?? null,
  status: 'modified' as const,
})

const makeStrategy = (
  options: {
    readonly repository?: string
    readonly raw?: (request: GitHubRawRequest) => RawReplay
    readonly rest?: (path: string) => RestReplay
  } = {},
) =>
  Effect.gen(function* () {
    const repository = options.repository ?? 'octo-org/octo-repo'
    const replaying = makeReplayingGitHubPort({
      viewer: 'ada',
      answerRest: request => {
        if (options.rest !== undefined) {
          return options.rest(request.path)
        }
        if (request.path === `/repos/${repository}/pulls/7`) {
          return { _tag: 'Answer', body: { base: { sha: baseSha } } }
        }
        if (request.path === `/repos/${repository}/compare/${baseSha}...${headSha}?per_page=1&page=2`) {
          return { _tag: 'Answer', body: { merge_base_commit: { sha: mergeBaseSha } } }
        }
        return { _tag: 'Failure', error: failure(target.host, 404) }
      },
      answerRaw: request => options.raw?.(request) ?? { _tag: 'Failure', error: failure(target.host, 404) },
    })
    const strategy = yield* makeGitHubStrategy(replaying.port)

    return {
      strategy,
      as: repository === 'octo-org/octo-repo' ? target : { ...target, repository },
      rawCalls: replaying.rawCalls,
      restCalls: replaying.restCalls,
    }
  })

const makeStalledFetch =
  (stalled: 'pulls' | 'compare'): typeof globalThis.fetch =>
  async input => {
    const address = String(input)
    if (address.includes('/contents/')) {
      return new Response(pngAfter)
    }
    if (address.includes('/pulls/7')) {
      if (stalled === 'pulls') {
        return await new Promise<Response>(() => {})
      }
      return Response.json({ base: { sha: baseSha } })
    }
    if (address.includes('/compare/')) {
      if (stalled === 'compare') {
        return await new Promise<Response>(() => {})
      }
      return Response.json({ merge_base_commit: { sha: mergeBaseSha } })
    }
    return new Response('not found', { status: 404 })
  }

const makeStalledStrategy = (stalled: 'pulls' | 'compare') =>
  Effect.gen(function* () {
    const port = yield* makeGitHubHttpPort({
      host: target.host,
      fetch: makeStalledFetch(stalled),
      readToken: Effect.succeed(Redacted.make('tok')),
    })
    return yield* makeGitHubStrategy(port)
  })

const requestOf = (
  shownDiff: ShownDiff = { _tag: 'AllChanges', headSha },
  file: { readonly path: string; readonly previousPath: string | null; readonly status: PullRequestFileStatus } = modified(),
) => ({ shownDiff, path: file.path, previousPath: file.previousPath, status: file.status })

describe('GitHubStrategy.pullRequestChangedImage', () => {
  it.effect('reads both sides of each status, the old side at the old path of a rename', () =>
    Effect.gen(function* () {
      const contents = new Map([
        [`${mergeBaseSha}:assets/logo.png`, pngBefore],
        [`${headSha}:assets/logo.png`, pngAfter],
        [`${mergeBaseSha}:assets/old name.png`, pngBefore],
        [`${headSha}:assets/new name.png`, pngAfter],
      ])
      const { strategy, rawCalls, restCalls } = yield* makeStrategy({
        raw: request => {
          const { ref, path } = rawKey(request)
          const bytes = contents.get(`${ref}:${path}`)
          return bytes === undefined ? { _tag: 'Failure', error: failure(target.host, 404) } : rawBytes(bytes)
        },
      })
      const cases: ReadonlyArray<{
        readonly status: PullRequestFileStatus
        readonly path: string
        readonly previousPath: string | null
        readonly before: unknown
        readonly after: unknown
      }> = [
        { status: 'added', path: 'assets/logo.png', previousPath: null, before: absent, after: image(pngAfter) },
        { status: 'removed', path: 'assets/logo.png', previousPath: null, before: image(pngBefore), after: absent },
        { status: 'modified', path: 'assets/logo.png', previousPath: null, before: image(pngBefore), after: image(pngAfter) },
        { status: 'renamed', path: 'assets/new name.png', previousPath: 'assets/old name.png', before: image(pngBefore), after: image(pngAfter) },
        { status: 'copied', path: 'assets/new name.png', previousPath: 'assets/old name.png', before: image(pngBefore), after: image(pngAfter) },
        { status: 'unchanged', path: 'assets/logo.png', previousPath: null, before: image(pngBefore), after: image(pngAfter) },
      ]
      for (const entry of cases) {
        const answer = yield* strategy.pullRequestChangedImage(target, requestOf(undefined, entry))
        expect(answer, entry.status).toEqual({ before: entry.before, after: entry.after })
      }
      expect(rawCalls().every(request => request.accept === 'application/vnd.github.raw+json' && request.maxBytes === IMAGE_BYTE_LIMIT)).toBe(true)
      expect(restCalls().some(request => request.path.includes('/compare/'))).toBe(true)
    }),
  )

  it.effect('reads a fork pull request only in its own repository', () =>
    Effect.gen(function* () {
      const repository = 'acme/demo'
      const { strategy, as, rawCalls, restCalls } = yield* makeStrategy({
        repository,
        raw: request => {
          const { ref, path } = rawKey(request, repository)
          return ref === headSha && path === 'assets/logo.png' ? rawBytes(pngAfter) : { _tag: 'Failure', error: failure(target.host, 404) }
        },
      })
      const answer = yield* strategy.pullRequestChangedImage(
        as,
        requestOf({ _tag: 'AllChanges', headSha }, { path: 'assets/logo.png', previousPath: null, status: 'added' }),
      )
      expect(answer).toEqual({ before: absent, after: image(pngAfter) })
      expect(rawCalls().every(request => request.path.startsWith(`/repos/${repository}/contents/`))).toBe(true)
      expect(restCalls().every(request => request.path.startsWith(`/repos/${repository}/`))).toBe(true)
    }),
  )

  it.effect('reads one commit against its parent, and has no before for a root commit', () =>
    Effect.gen(function* () {
      const { strategy, rawCalls, restCalls } = yield* makeStrategy({
        raw: request => {
          const { ref, path } = rawKey(request)
          if (path !== 'assets/logo.png') {
            return { _tag: 'Failure', error: failure(target.host, 404) }
          }
          return ref === passengerSha ? rawBytes(pngBefore) : ref === headSha ? rawBytes(pngAfter) : { _tag: 'Failure', error: failure(target.host, 404) }
        },
      })
      const withParent = yield* strategy.pullRequestChangedImage(target, requestOf({ _tag: 'OneCommit', sha: headSha, parentSha: passengerSha }))
      expect(withParent).toEqual({ before: image(pngBefore), after: image(pngAfter) })
      expect(restCalls()).toEqual([])

      const root = yield* strategy.pullRequestChangedImage(target, requestOf({ _tag: 'OneCommit', sha: headSha, parentSha: null }))
      expect(root).toEqual({ before: absent, after: image(pngAfter) })
      expect(rawCalls().every(request => rawKey(request).ref === headSha)).toBe(false)
      expect(rawCalls().filter(request => rawKey(request).ref === passengerSha)).toHaveLength(1)
    }),
  )

  it.effect('fails the old side when the merge base cannot be read, without falling back to the base branch tip', () =>
    Effect.gen(function* () {
      const { strategy, rawCalls, restCalls } = yield* makeStrategy({
        rest: path => {
          if (path.endsWith('/pulls/7')) {
            return { _tag: 'Answer', body: { base: { sha: baseSha } } }
          }
          return { _tag: 'Failure', error: failure(target.host, 404) }
        },
        raw: request => {
          const { ref, path } = rawKey(request)
          return ref === headSha && path === 'assets/logo.png' ? rawBytes(pngAfter) : rawBytes(pngBefore)
        },
      })
      const answer = yield* strategy.pullRequestChangedImage(target, requestOf())
      expect(answer).toEqual({ before: unavailable('merge-base'), after: image(pngAfter) })
      expect(restCalls().some(request => request.path.includes('/compare/'))).toBe(true)
      expect(rawCalls().every(request => rawKey(request).ref === headSha)).toBe(true)
    }),
  )

  it.effect('fails one side on 404 or sizes, and keeps the other side; reads the type from the bytes and names LFS and unsafe SVG', () =>
    Effect.gen(function* () {
      const { strategy } = yield* makeStrategy({
        raw: request => {
          const { ref, path } = rawKey(request)
          if (ref === mergeBaseSha) {
            if (path === 'missing.png') {
              return { _tag: 'Failure', error: failure(target.host, 404) }
            }
            if (path === 'huge.png') {
              return rawOverLimit
            }
            if (path === 'notes.png') {
              return rawBytes(text('plain text'))
            }
            if (path === 'unsafe.svg') {
              return rawBytes(unsafeSvg)
            }
            if (path === 'large.svg') {
              return rawBytes(lfsPointer)
            }
            if (path === 'safe.svg') {
              return rawBytes(safeSvg)
            }
          }
          if (ref === headSha) {
            return rawBytes(pngOther)
          }
          return { _tag: 'Failure', error: failure(target.host, 404) }
        },
      })
      expect(yield* strategy.pullRequestChangedImage(target, requestOf(undefined, { path: 'missing.png', previousPath: null, status: 'modified' }))).toEqual({
        before: unavailable('missing'),
        after: image(pngOther),
      })
      expect(yield* strategy.pullRequestChangedImage(target, requestOf(undefined, { path: 'huge.png', previousPath: null, status: 'modified' }))).toEqual({
        before: unavailable('size'),
        after: image(pngOther),
      })
      expect(yield* strategy.pullRequestChangedImage(target, requestOf(undefined, { path: 'notes.png', previousPath: null, status: 'modified' }))).toEqual({
        before: unavailable('type'),
        after: image(pngOther),
      })
      expect(yield* strategy.pullRequestChangedImage(target, requestOf(undefined, { path: 'unsafe.svg', previousPath: null, status: 'modified' }))).toEqual({
        before: unavailable('type'),
        after: image(pngOther),
      })
      expect(yield* strategy.pullRequestChangedImage(target, requestOf(undefined, { path: 'large.svg', previousPath: null, status: 'modified' }))).toEqual({
        before: unavailable('lfs'),
        after: image(pngOther),
      })
      expect(yield* strategy.pullRequestChangedImage(target, requestOf(undefined, { path: 'safe.svg', previousPath: null, status: 'modified' }))).toEqual({
        before: image(safeSvg, 'image/svg+xml'),
        after: image(pngOther),
      })
    }),
  )

  it.effect('refuses a bad path or revision without a request', () =>
    Effect.gen(function* () {
      const { strategy, rawCalls, restCalls } = yield* makeStrategy()
      const badPath = yield* Effect.flip(
        strategy.pullRequestChangedImage(target, requestOf(undefined, { path: 'assets/../logo.png', previousPath: null, status: 'added' })),
      )
      const badRevision = yield* Effect.flip(strategy.pullRequestChangedImage(target, requestOf({ _tag: 'OneCommit', sha: 'abc', parentSha: null })))
      const badPrevious = yield* Effect.flip(
        strategy.pullRequestChangedImage(target, requestOf(undefined, { path: 'logo.png', previousPath: 'old//logo.png', status: 'renamed' })),
      )
      expect([badPath._tag, badRevision._tag, badPrevious._tag]).toEqual(['ForgeRequestFailed', 'ForgeRequestFailed', 'ForgeRequestFailed'])
      expect(rawCalls()).toEqual([])
      expect(restCalls()).toEqual([])
    }),
  )

  it.effect('encodes every path segment of a name with spaces, #, ? and accents', () =>
    Effect.gen(function* () {
      const path = 'assets/my photo #1?v=2 café.png'
      const { strategy, rawCalls } = yield* makeStrategy({
        raw: request => {
          const { ref, path: decoded } = rawKey(request)
          return ref === headSha && decoded === path ? rawBytes(pngAfter) : { _tag: 'Failure', error: failure(target.host, 404) }
        },
      })
      const answer = yield* strategy.pullRequestChangedImage(target, requestOf(undefined, { path, previousPath: null, status: 'added' }))
      expect(answer).toEqual({ before: absent, after: image(pngAfter) })
      expect(rawCalls()[0]?.path).toBe(`/repos/octo-org/octo-repo/contents/assets/my%20photo%20%231%3Fv%3D2%20caf%C3%A9.png?ref=${headSha}`)
    }),
  )

  it.effect('maps typed failure kinds of the port without matching the message', () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<{
        readonly path: string
        readonly kind: NonNullable<GitHubRequestFailed['kind']>
        readonly status: number
        readonly message: string
        readonly reason: string
      }> = [
        {
          path: 'docs/redirect-flow.png',
          kind: 'network',
          status: 0,
          message: 'GET /repos/octo-org/octo-repo/contents/docs/redirect-flow.png: reset',
          reason: 'network',
        },
        { path: 'docs/other.png', kind: 'redirects', status: 302, message: 'redirected', reason: 'redirects' },
        { path: 'docs/slow.png', kind: 'time', status: 0, message: 'slow', reason: 'time' },
      ]
      const { strategy } = yield* makeStrategy({
        raw: request => {
          const entry = cases.find(each => rawKey(request).path === each.path)
          if (entry === undefined) {
            return { _tag: 'Failure', error: failure(target.host, 404) }
          }
          return {
            _tag: 'Failure',
            error: new GitHubRequestFailed({
              host: target.host,
              status: entry.status === 0 ? null : entry.status,
              kind: entry.kind,
              message: entry.message,
            }),
          }
        },
      })
      for (const entry of cases) {
        const answer = yield* strategy.pullRequestChangedImage(target, requestOf(undefined, { path: entry.path, previousPath: null, status: 'added' }))
        expect(answer, entry.path).toEqual({ before: absent, after: unavailable(entry.reason) })
      }
    }),
  )

  it.effect('puts a time limit on each whole side, so a stalled base or compare answers time and keeps the other side', () =>
    Effect.gen(function* () {
      for (const stalled of ['pulls', 'compare'] as const) {
        const strategy = yield* makeStalledStrategy(stalled)
        const running = yield* Effect.forkChild(strategy.pullRequestChangedImage(target, requestOf()))
        yield* TestClock.adjust(CHANGED_IMAGE_SIDE_TIME_LIMIT)
        const answer = yield* Fiber.join(running)
        expect(answer, stalled).toEqual({ before: unavailable('time'), after: image(pngAfter) })
      }
    }),
  )

  it.effect('reads the content again from the cache, and does not cache a failed read', () =>
    Effect.gen(function* () {
      let rawReads = 0
      const { strategy, rawCalls, restCalls } = yield* makeStrategy({
        raw: request => {
          rawReads += 1
          const { ref } = rawKey(request)
          return ref === mergeBaseSha ? rawBytes(pngBefore) : rawBytes(pngAfter)
        },
      })
      const input = requestOf()
      expect(yield* strategy.pullRequestChangedImage(target, input)).toEqual({ before: image(pngBefore), after: image(pngAfter) })
      expect(yield* strategy.pullRequestChangedImage(target, input)).toEqual({ before: image(pngBefore), after: image(pngAfter) })
      expect([rawReads, rawCalls().length]).toEqual([2, 2])
      expect(restCalls().filter(request => request.path.includes('/compare/'))).toHaveLength(1)

      let attempts = 0
      const flaky = yield* makeStrategy({
        raw: () => {
          attempts += 1
          return attempts === 1 ? { _tag: 'Failure', error: failure(target.host, 404) } : rawBytes(pngAfter)
        },
      })
      const added = requestOf(undefined, { path: 'assets/logo.png', previousPath: null, status: 'added' })
      expect(yield* flaky.strategy.pullRequestChangedImage(target, added)).toEqual({ before: absent, after: unavailable('missing') })
      expect(yield* flaky.strategy.pullRequestChangedImage(target, added)).toEqual({ before: absent, after: image(pngAfter) })
      expect(attempts).toBe(2)
    }),
  )
})
