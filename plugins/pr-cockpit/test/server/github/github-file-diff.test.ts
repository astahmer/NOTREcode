import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, Option } from 'effect'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import type { FileDiffUnavailableReason, PullRequestFileDiffRequest } from '../../../src/domain/pull-request-file-diff.ts'
import { FILE_DIFF_RESPONSE_BYTE_LIMIT } from '../../../src/domain/pull-request-file-diff.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { makeReplayingGitHubPort } from '../../support/replaying-github-port.ts'
import type { RawReplay, RestReplay } from '../../support/replaying-github-port.ts'
import { ForgeRequestFailed, ForgeSignInRequired } from '../../../src/server/forge/forge-strategy.ts'
import type { ForgeError } from '../../../src/server/forge/forge-strategy.ts'
import { makeGitHubFileDiffReader } from '../../../src/server/github/github-file-diff.ts'
import { GitHubAuthUnavailable, GitHubRequestFailed } from '../../../src/server/github/github-port.ts'
import type { GitHubPortError, GitHubRawRequest } from '../../../src/server/github/github-port.ts'

const target = makePullRequestTarget(7)
const host = ForgeHost.make('github.com')
const headSha = 'b'.repeat(40)
const mergeBase = 'c'.repeat(40)
const parentSha = 'd'.repeat(40)
const toForgeError = (error: GitHubPortError): ForgeError =>
  error._tag === 'GitHubAuthUnavailable'
    ? new ForgeSignInRequired({ host: error.host, reason: error.reason, message: error.message, hint: 'Run `gh auth login`.' })
    : new ForgeRequestFailed({ host: error.host, message: error.message })

const section = (path: string, oldLine = 'old', newLine = 'new') =>
  `diff --git a/${path} b/${path}\nindex 1..2 100644\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${oldLine}\n+${newLine}\n`

const header = (name: string) => [`diff --git ${name} ${name}`, `--- ${name}`, `+++ ${name}`, '@@ -1 +1 @@', '-old', '+new', ''].join('\n')

const removed = (path: string) => ({
  filename: path,
  status: 'removed',
  additions: 0,
  deletions: 1,
  contents_url: `https://api.github.com/repos/octo-org/octo-repo/contents/${path}?ref=before-removal`,
})

const requestOf = (overrides: Partial<PullRequestFileDiffRequest> = {}): PullRequestFileDiffRequest => ({
  shownDiff: { _tag: 'AllChanges', headSha },
  path: 'src/big.ts',
  previousPath: null,
  status: 'modified',
  additions: 1,
  deletions: 1,
  ...overrides,
})

const pageFile = (request: PullRequestFileDiffRequest, patch?: string) => ({
  filename: request.path,
  status: 'modified',
  additions: request.additions,
  deletions: request.deletions,
  contents_url: `https://api.github.com/repos/octo-org/octo-repo/contents/${request.path}?ref=${headSha}`,
  ...(patch === undefined ? null : { patch }),
})

const makeReader = (options: {
  readonly page?: (request: ParsedRestRequest) => RestReplay
  readonly raw?: (request: GitHubRawRequest) => RawReplay
  readonly mergeBase?: () => Effect.Effect<string | null, ForgeError>
}) => {
  const replaying = makeReplayingGitHubPort({
    viewer: 'ada',
    answerRest: request => options.page?.(request) ?? { _tag: 'Failure', error: new GitHubRequestFailed({ host, status: 404, message: 'nope' }) },
    answerRaw: request => options.raw?.(request) ?? { _tag: 'Failure', error: new GitHubRequestFailed({ host, status: 500, message: 'boom' }) },
  })
  const readerEffect = makeGitHubFileDiffReader({
    rest: request => replaying.port.rest(request),
    raw: request => replaying.port.raw(request),
    mergeBaseOf: () => (options.mergeBase === undefined ? Effect.succeed(mergeBase) : options.mergeBase()),
    toForgeError,
  })
  return { readerEffect, replaying }
}

interface ParsedRestRequest {
  readonly path: string
}

const bytes = (text: string): RawReplay => ({ _tag: 'Answer', body: { _tag: 'Read', bytes: new TextEncoder().encode(text) } })

const pageNumberOf = (path: string): number => Number(/[?&]page=(?<page>\d+)/u.exec(path)?.groups?.page ?? '1')

describe('makeGitHubFileDiffReader', () => {
  it.effect('takes a patch from the file list page without reading the full diff', () =>
    Effect.gen(function* () {
      const request = requestOf()
      const { readerEffect, replaying } = makeReader({
        page: () => ({ _tag: 'Answer', body: [pageFile(request, '@@ -1 +1 @@\n-old\n+new')] }),
      })
      const read = yield* readerEffect
      expect(yield* read(target, request)).toEqual({ _tag: 'Found', patch: '@@ -1 +1 @@\n-old\n+new' })
      expect(replaying.rawCalls()).toEqual([])
      expect(replaying.restCalls().map(call => call.path)).toEqual(['/repos/octo-org/octo-repo/pulls/7/files?per_page=100&page=1'])
    }),
  )

  it.effect('reads the compare diff at the merge base and head when GitHub gives no patch, cuts the file and caches the diff', () =>
    Effect.gen(function* () {
      let mergeBaseCalls = 0
      const diff = section('src/big.ts', 'before', 'after') + section('other.ts', 'x', 'y')
      const { readerEffect, replaying } = makeReader({
        page: () => ({ _tag: 'Answer', body: [pageFile(requestOf())] }),
        raw: () => bytes(diff),
        mergeBase: () =>
          Effect.sync(() => {
            mergeBaseCalls += 1
            return mergeBase
          }),
      })
      const read = yield* readerEffect
      expect(yield* read(target, requestOf())).toEqual({
        _tag: 'Found',
        patch: section('src/big.ts', 'before', 'after'),
      })
      const second = requestOf({ path: 'other.ts' })
      expect(yield* read(target, second)).toEqual({ _tag: 'Found', patch: section('other.ts', 'x', 'y') })
      expect(replaying.rawCalls()).toEqual([
        {
          path: `/repos/octo-org/octo-repo/compare/${mergeBase}...${headSha}`,
          accept: 'application/vnd.github.diff',
          maxBytes: FILE_DIFF_RESPONSE_BYTE_LIMIT,
        },
      ])
      expect(mergeBaseCalls).toBeGreaterThan(0)
    }),
  )

  it.effect('reads one commit diff and uses commit files page only for that commit', () =>
    Effect.gen(function* () {
      const request = requestOf({ shownDiff: { _tag: 'OneCommit', sha: headSha, parentSha } })
      const { readerEffect, replaying } = makeReader({
        page: req => {
          if (req.path.startsWith(`/repos/octo-org/octo-repo/commits/${headSha}?`)) {
            return { _tag: 'Answer', body: { sha: headSha, parents: [{ sha: parentSha }], files: [pageFile(request, '@@ -1 +1 @@\n-old\n+new')] } }
          }
          return { _tag: 'Failure', error: new GitHubRequestFailed({ host, status: 404, message: 'nope' }) }
        },
      })
      const read = yield* readerEffect
      expect(yield* read(target, request)).toEqual({ _tag: 'Found', patch: '@@ -1 +1 @@\n-old\n+new' })
      expect(replaying.rawCalls()).toEqual([])
      expect(replaying.restCalls().map(call => call.path)).toEqual([`/repos/octo-org/octo-repo/commits/${headSha}?per_page=100&page=1`])

      const fallback = makeReader({
        page: () => ({ _tag: 'Answer', body: { sha: headSha, parents: [{ sha: parentSha }], files: [pageFile(request)] } }),
        raw: () => bytes(section('src/big.ts', 'old', 'new')),
      })
      const fallbackRead = yield* fallback.readerEffect
      expect(yield* fallbackRead(target, request)).toMatchObject({ _tag: 'Found' })
      expect(fallback.replaying.rawCalls().map(call => call.path)).toEqual([`/repos/octo-org/octo-repo/commits/${headSha}`])
    }),
  )

  it.effect('answers 406, over 32 MB, time, missing, not text and other failures with their reasons, reusing cached bytes for not text', () =>
    Effect.gen(function* () {
      const scenarios: ReadonlyArray<readonly [RawReplay, FileDiffUnavailableReason]> = [
        [{ _tag: 'Failure', error: new GitHubRequestFailed({ host, status: 406, message: 'too big' }) }, 'no-diff'],
        [{ _tag: 'Answer', body: { _tag: 'OverLimit' } }, 'too-large'],
        [{ _tag: 'Failure', error: new GitHubRequestFailed({ host, status: null, kind: 'time', message: 'slow' }) }, 'time'],
        [{ _tag: 'Failure', error: new GitHubRequestFailed({ host, status: 404, message: 'gone' }) }, 'missing'],
        [{ _tag: 'Answer', body: { _tag: 'Read', bytes: new Uint8Array([0xff, 0xfe]) } }, 'not-text'],
        [{ _tag: 'Failure', error: new GitHubRequestFailed({ host, status: 500, message: 'boom' }) }, 'failed'],
      ]
      for (const [rawAnswer, reason] of scenarios) {
        const { readerEffect, replaying } = makeReader({
          page: () => ({ _tag: 'Answer', body: [pageFile(requestOf())] }),
          raw: () => rawAnswer,
        })
        const read = yield* readerEffect
        expect(yield* read(target, requestOf()), reason).toEqual({ _tag: 'Unavailable', reason })
        expect(yield* read(target, requestOf()), reason).toEqual({ _tag: 'Unavailable', reason })
        expect(replaying.rawCalls(), reason).toHaveLength(reason === 'not-text' ? 1 : 2)
      }
    }),
  )

  it.effect('refuses mismatched counts, unparseable patches and missing sections', () =>
    Effect.gen(function* () {
      const badCounts = makeReader({
        page: () => ({ _tag: 'Answer', body: [pageFile(requestOf())] }),
        raw: () => bytes(section('src/big.ts', 'a', 'b')),
      })
      const badRead = yield* badCounts.readerEffect
      expect(yield* badRead(target, requestOf({ additions: 5 }))).toEqual({ _tag: 'Unavailable', reason: 'refused' })
      expect(yield* badRead(target, requestOf({ path: 'src/missing.ts' }))).toEqual({ _tag: 'Unavailable', reason: 'absent' })
      const unparseable = makeReader({
        page: () => ({ _tag: 'Answer', body: [pageFile(requestOf(), 'not a diff')] }),
      })
      const unparseableRead = yield* unparseable.readerEffect
      expect(yield* unparseableRead(target, requestOf())).toEqual({ _tag: 'Unavailable', reason: 'refused' })
    }),
  )

  it.effect('goes on past a page holding only removed files, and believes a patch only once the head is known from a later page of the same search', () =>
    Effect.gen(function* () {
      const request = requestOf({ status: 'removed', additions: 0, deletions: 1 })
      const removedPage = Array.from({ length: 100 }, (_, index) => removed(index === 0 ? request.path : `gone-${index}.ts`))
      const pageOnePatch = '@@ -1 +0,0 @@\n-bye'
      const { readerEffect, replaying } = makeReader({
        page: req =>
          req.path.endsWith('&page=1')
            ? { _tag: 'Answer', body: removedPage.map((entry, index) => (index === 0 ? { ...entry, patch: pageOnePatch } : entry)) }
            : { _tag: 'Answer', body: [pageFile(requestOf())] },
      })
      const read = yield* readerEffect
      expect(yield* read(target, request)).toEqual({ _tag: 'Found', patch: pageOnePatch })
      expect(replaying.rawCalls()).toEqual([])
      expect(replaying.restCalls().map(call => call.path)).toEqual([
        '/repos/octo-org/octo-repo/pulls/7/files?per_page=100&page=1',
        '/repos/octo-org/octo-repo/pulls/7/files?per_page=100&page=2',
      ])

      const modifiedRequest = requestOf()
      const unknown = makeReader({
        page: () => ({ _tag: 'Answer', body: [{ ...removed(modifiedRequest.path), patch: pageOnePatch }] }),
        raw: () => bytes(section('src/big.ts', 'old', 'new')),
      })
      const unknownRead = yield* unknown.readerEffect
      expect(yield* unknownRead(target, modifiedRequest)).toMatchObject({ _tag: 'Found' })
      expect(unknown.replaying.rawCalls()).toHaveLength(1)

      const moved = makeReader({
        page: req =>
          req.path.endsWith('&page=1')
            ? { _tag: 'Answer', body: removedPage.map((entry, index) => (index === 0 ? { ...entry, patch: pageOnePatch } : entry)) }
            : {
                _tag: 'Answer',
                body: [
                  {
                    ...pageFile(modifiedRequest),
                    contents_url: `https://api.github.com/repos/octo-org/octo-repo/contents/x?ref=${'e'.repeat(40)}`,
                  },
                ],
              },
        raw: () => bytes(section('src/big.ts', 'old', 'new')),
      })
      const movedRead = yield* moved.readerEffect
      expect(yield* movedRead(target, modifiedRequest)).toMatchObject({ _tag: 'Found' })
      expect(moved.replaying.rawCalls()).toHaveLength(1)
    }),
  )

  it.effect('answers a type change as its own reason and reads another file even when its bytes are not UTF-8', () =>
    Effect.gen(function* () {
      const typeChange = [
        'diff --git a/link b/link',
        'deleted file mode 100644',
        '--- a/link',
        '+++ /dev/null',
        '@@ -1 +0,0 @@',
        '-target',
        'diff --git a/link b/link',
        'new file mode 120000',
        '--- /dev/null',
        '+++ b/link',
        '@@ -0,0 +1 @@',
        '+target',
        '',
      ].join('\n')
      const typeChangeReader = makeReader({
        page: () => ({ _tag: 'Answer', body: [] }),
        raw: () => bytes(typeChange),
      })
      const typeChangeRead = yield* typeChangeReader.readerEffect
      expect(yield* typeChangeRead(target, requestOf({ path: 'link' }))).toEqual({ _tag: 'Unavailable', reason: 'type-change' })

      const good = section('src/big.ts', 'old', 'new')
      const badOther = new Uint8Array([0xff, 0xfe, 0x0a])
      const first = new TextEncoder().encode(section('other.ts'))
      const bytesAnswer: RawReplay = {
        _tag: 'Answer',
        body: { _tag: 'Read', bytes: new Uint8Array([...first, ...badOther, ...new TextEncoder().encode(good)]) },
      }
      const mixed = makeReader({ page: () => ({ _tag: 'Answer', body: [] }), raw: () => bytesAnswer })
      const mixedRead = yield* mixed.readerEffect
      expect(yield* mixedRead(target, requestOf({ path: 'src/big.ts' }))).toEqual({ _tag: 'Found', patch: good })
    }),
  )

  it.effect('rejects a page from another head and reads the pinned compare instead', () =>
    Effect.gen(function* () {
      const request = requestOf()
      const { readerEffect, replaying } = makeReader({
        page: () => ({
          _tag: 'Answer',
          body: [
            {
              ...pageFile(request, '@@ -1 +1 @@\n-wrong\n+wrong'),
              contents_url: `https://api.github.com/repos/octo-org/octo-repo/contents/${request.path}?ref=${'e'.repeat(40)}`,
            },
          ],
        }),
        raw: () => bytes(section('src/big.ts', 'old', 'new')),
      })
      const read = yield* readerEffect
      expect(yield* read(target, request)).toMatchObject({ _tag: 'Found' })
      expect(replaying.rawCalls().map(call => call.path)).toEqual([`/repos/octo-org/octo-repo/compare/${mergeBase}...${headSha}`])
    }),
  )

  it.effect('cuts out spaces, quoted paths and renamed files from a scripted diff', () =>
    Effect.gen(function* () {
      const diff = [
        header('a/docs/my file.txt'),
        header(String.raw`"a/caf\303\251.txt"`),
        [
          'diff --git a/src/old name.ts b/src/new name.ts',
          'similarity index 80%',
          'rename from src/old name.ts',
          'rename to src/new name.ts',
          '--- a/src/old name.ts',
          '+++ b/src/new name.ts',
          '@@ -1 +1 @@',
          '-left',
          '+right',
          '',
        ].join('\n'),
      ].join('')
      const cases = [
        requestOf({ path: 'docs/my file.txt' }),
        requestOf({ path: 'café.txt' }),
        requestOf({ path: 'src/new name.ts', previousPath: 'src/old name.ts', status: 'renamed' }),
      ]
      const reader = makeReader({
        page: () => ({ _tag: 'Answer', body: [] }),
        raw: () => bytes(diff),
      })
      const read = yield* reader.readerEffect
      for (const request of cases) {
        expect(yield* read(target, request)).toMatchObject({ _tag: 'Found' })
      }
      expect(reader.replaying.rawCalls()).toHaveLength(1)
    }),
  )

  it.effect('shares one raw read between two files of the same diff pressed together', () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>()
      const started = yield* Deferred.make<void>()
      let rawCalls = 0
      const diff = section('src/a.ts', 'old', 'new') + section('src/b.ts', 'left', 'right')
      const readerEffect = makeGitHubFileDiffReader({
        rest: request =>
          Effect.succeed({
            status: 200,
            body: request.path.includes('/pulls/7/files')
              ? [
                  { filename: 'src/a.ts', status: 'modified', additions: 1, deletions: 1, contents_url: `https://api.github.com/x?ref=${headSha}` },
                  { filename: 'src/b.ts', status: 'modified', additions: 1, deletions: 1, contents_url: `https://api.github.com/x?ref=${headSha}` },
                ]
              : null,
            rateLimit: Option.none(),
          }),
        raw: () =>
          Effect.gen(function* () {
            rawCalls += 1
            yield* Deferred.succeed(started, undefined)
            yield* Deferred.await(gate)

            return { body: { _tag: 'Read' as const, bytes: new TextEncoder().encode(diff) }, rateLimit: Option.none() }
          }),
        mergeBaseOf: () => Effect.succeed(mergeBase),
        toForgeError,
      })
      const read = yield* readerEffect
      const fiberA = yield* read(target, requestOf({ path: 'src/a.ts' })).pipe(Effect.forkChild)
      const fiberB = yield* read(target, requestOf({ path: 'src/b.ts' })).pipe(Effect.forkChild)
      yield* Deferred.await(started)
      yield* Deferred.succeed(gate, undefined)
      const answerA = yield* Fiber.join(fiberA)
      const answerB = yield* Fiber.join(fiberB)
      expect([answerA._tag, answerB._tag]).toEqual(['Found', 'Found'])
      expect(rawCalls).toBe(1)
    }),
  )

  it.effect('passes auth failures through and rejects a bad path with no read', () =>
    Effect.gen(function* () {
      const auth = makeReader({
        page: () => ({ _tag: 'Failure', error: new GitHubAuthUnavailable({ host, reason: 'signed-out', message: 'signed out' }) }),
      })
      const readAuth = yield* auth.readerEffect
      expect(yield* Effect.flip(readAuth(target, requestOf()))).toMatchObject({ _tag: 'ForgeSignInRequired' })
      const invalid = makeReader({})
      const readInvalid = yield* invalid.readerEffect
      expect(yield* Effect.flip(readInvalid(target, requestOf({ path: 'src/../a.ts' })))).toMatchObject({ _tag: 'ForgeRequestFailed' })
      expect(invalid.replaying.restCalls()).toEqual([])
    }),
  )

  it.effect('finds a file listed past page 3 with four requests and stops at its page, for all changes and one commit', () =>
    Effect.gen(function* () {
      const patchText = '@@ -1 +1 @@\n-old\n+new'
      const listedAt = (path: string, patch?: string) => ({
        filename: path,
        status: 'modified',
        additions: 1,
        deletions: 1,
        contents_url: `https://api.github.com/repos/octo-org/octo-repo/contents/${path}?ref=${headSha}`,
        ...(patch === undefined ? null : { patch }),
      })
      const changed = requestOf({ path: 'src/page4.ts' })
      const all = makeReader({
        page: req => {
          const page = pageNumberOf(req.path)
          return page === 4
            ? { _tag: 'Answer', body: [listedAt(changed.path, patchText)] }
            : { _tag: 'Answer', body: Array.from({ length: 100 }, (_, index) => listedAt(`src/filler-${page}-${index}.ts`)) }
        },
      })
      const allRead = yield* all.readerEffect
      expect(yield* allRead(target, changed)).toEqual({ _tag: 'Found', patch: patchText })
      expect(all.replaying.restCalls().map(call => call.path)).toEqual([
        '/repos/octo-org/octo-repo/pulls/7/files?per_page=100&page=1',
        '/repos/octo-org/octo-repo/pulls/7/files?per_page=100&page=2',
        '/repos/octo-org/octo-repo/pulls/7/files?per_page=100&page=3',
        '/repos/octo-org/octo-repo/pulls/7/files?per_page=100&page=4',
      ])
      expect(all.replaying.rawCalls()).toEqual([])

      const oneCommit = requestOf({ path: 'src/page4-commit.ts', shownDiff: { _tag: 'OneCommit', sha: headSha, parentSha } })
      const commit = makeReader({
        page: req => {
          const page = pageNumberOf(req.path)
          const files =
            page === 4 ? [listedAt(oneCommit.path, patchText)] : Array.from({ length: 100 }, (_, index) => listedAt(`src/filler-${page}-${index}.ts`))
          return { _tag: 'Answer', body: { sha: headSha, parents: [{ sha: parentSha }], files } }
        },
      })
      const commitRead = yield* commit.readerEffect
      expect(yield* commitRead(target, oneCommit)).toEqual({ _tag: 'Found', patch: patchText })
      expect(commit.replaying.restCalls().map(call => call.path)).toEqual([
        `/repos/octo-org/octo-repo/commits/${headSha}?per_page=100&page=1`,
        `/repos/octo-org/octo-repo/commits/${headSha}?per_page=100&page=2`,
        `/repos/octo-org/octo-repo/commits/${headSha}?per_page=100&page=3`,
        `/repos/octo-org/octo-repo/commits/${headSha}?per_page=100&page=4`,
      ])
      expect(commit.replaying.rawCalls()).toEqual([])
    }),
  )
})
