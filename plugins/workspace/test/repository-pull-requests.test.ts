import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { withInvocation } from '@notrecode/kernel/invocation'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { exposureOf } from '@notrecode/runtime-contracts/exposure-groups'
import { personOnlyPlugin } from '@notrecode/runtime-contracts/person-only'
import { type SecretsShape, Secrets } from '@notrecode/runtime-contracts/secrets'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { Effect, FileSystem, Layer, Path, Redacted, Result } from 'effect'
import { HttpClient } from 'effect/http'
import { ChildProcessSpawner } from 'effect/process'
import { workspacePlugin } from '../src/index.ts'
import { readLastFetch } from '../src/last-fetch.ts'
import { makeGit } from '../src/git.ts'
import { makeJj } from '../src/jj.ts'
import type { ForgeSetting } from '../src/pull-requests.ts'
import {
  vcsLastFetch,
  vcsPullRequestGet,
  vcsPullRequestImage,
  vcsPullRequestMerge,
  vcsPullRequestOverview,
  vcsPullRequestSearch,
} from '../src/repository-pull-request-contracts.ts'
import { type Answer, answering, type Asked, fakeHttp, type HttpAnswer } from './fake-forge.ts'
import { executable, jjEnvironment } from './harness.ts'

const token: SecretsShape = { resolve: ref => Effect.succeed(Redacted.make(`fixture-token-of-${ref}`)) }

const database = temporaryDatabase('workspace-repository-pull-requests.db')

const services = () => Layer.mergeAll(NodeServices.layer, database, Workspace.layer('/notrecode-installation'), ShellJobs.layer)

const pullRequestsConfigCommand = ['notre', 'config', 'set', 'workspace.pullRequests.github.secret', 'secret:GITHUB'].join(' ')

const iso = (ms: number) => new Date(ms).toISOString()

interface KernelOptions {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly pullRequests?: { readonly github?: ForgeSetting; readonly gitlab?: ForgeSetting; readonly http?: HttpClient.HttpClient | undefined } | undefined
}

const makeRepositoryKernel = (options: KernelOptions) =>
  Effect.gen(function* () {
    return yield* makeKernelWithBus([
      workspacePlugin({
        command: 'jj',
        git: { command: 'git' },
        environment: jjEnvironment,
        pullRequests: options.pullRequests,
      }),
      toolsCorePlugin(),
      personOnlyPlugin,
    ])
  }).pipe(
    Effect.provide(
      Layer.mergeAll(Layer.merge(services(), Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, options.spawner)), Layer.succeed(Secrets, token)),
    ),
  )

const jjRepo = (asked: Asked, root: string, remote: string): Answer | undefined => {
  if (asked.program !== 'jj' || asked.cwd !== root) return undefined
  if (asked.args.includes('root')) return { stdout: `${root}\n` }
  if (asked.args.includes('git') && asked.args.includes('remote') && asked.args.includes('list')) return { stdout: `origin ${remote}\n` }
  return undefined
}

const ghNode = {
  number: 7,
  title: 'Add pull request tab',
  url: 'https://github.com/example/project/pull/7',
  state: 'MERGED',
  isDraft: false,
  author: { login: 'alice' },
  headRefName: 'topic',
  baseRefName: 'main',
  headRefOid: 'abc123',
  mergeCommit: { oid: 'def456' },
  additions: 12,
  deletions: 3,
  statusCheckRollup: {
    state: 'FAILURE',
    contexts: {
      nodes: [
        {
          __typename: 'CheckRun',
          name: 'unit tests',
          status: 'COMPLETED',
          conclusion: 'FAILURE',
          startedAt: iso(1_700_000_000_000),
          completedAt: iso(1_700_000_060_000),
          detailsUrl: 'https://github.com/example/project/actions/1',
        },
        {
          __typename: 'CheckRun',
          name: 'lint',
          status: 'COMPLETED',
          conclusion: 'SUCCESS',
          startedAt: iso(1_700_000_000_000),
          completedAt: iso(1_700_000_030_000),
          detailsUrl: null,
        },
      ],
    },
  },
  reviewDecision: 'CHANGES_REQUESTED',
  updatedAt: iso(1_700_000_100_000),
  mergedAt: iso(1_700_000_200_000),
}

const ghDraftNode = {
  number: 8,
  title: 'Draft work',
  url: 'https://github.com/example/project/pull/8',
  state: 'OPEN',
  isDraft: true,
  author: null,
  headRefName: 'wip',
  baseRefName: 'main',
  headRefOid: 'xyz789',
  mergeCommit: null,
  additions: 0,
  deletions: 0,
  statusCheckRollup: null,
  reviewDecision: null,
  updatedAt: iso(1_700_000_300_000),
  mergedAt: null,
}

describe('repository pull requests', () => {
  it.live(
    'reads the pull requests of an origin whose push URL differs, which jj lists after the fetch URL',
    () =>
      Effect.gen(function* () {
        const http = fakeHttp(() => ({ status: 200, body: { data: { repository: { pullRequests: { nodes: [ghNode] } } } } }))
        const spawner = answering(asked => jjRepo(asked, '/repos/project', 'https://github.com/example/project (push: DISABLED-local-only)'))
        const kernel = yield* makeRepositoryKernel({ spawner, pullRequests: { github: { secret: 'secret:GITHUB' }, http: http.client } })
        const listed = yield* kernel.invoke(vcsPullRequestOverview, { root: '/repos/project', state: 'all' })
        assert.strictEqual(listed.slug, 'example/project')
        assert.strictEqual(listed.rows.length, 1)
      }).pipe(Effect.provide(Layer.merge(services(), Layer.succeed(Secrets, token)))),
    20_000,
  )

  it.live(
    'maps GitHub GraphQL nodes to rows: merged, draft, lines, author and the checks rollup',
    () =>
      Effect.gen(function* () {
        const http = fakeHttp(request => {
          assert.strictEqual(request.method, 'POST')
          assert.strictEqual(request.url, 'https://api.github.com/graphql')
          // SAFETY: the request body is this test's own JSON, parsed for the GraphQL variables it sent.
          const body = JSON.parse(request.body ?? '{}') as { variables?: { states?: ReadonlyArray<string> } }
          assert.deepStrictEqual(body.variables?.states, ['OPEN', 'CLOSED', 'MERGED'])
          return { status: 200, body: { data: { repository: { pullRequests: { nodes: [ghNode, ghDraftNode] } } } } }
        })
        const spawner = answering(asked => jjRepo(asked, '/repos/project', 'git@github.com:example/project.git'))
        const kernel = yield* makeRepositoryKernel({ spawner, pullRequests: { github: { secret: 'secret:GITHUB' }, http: http.client } })
        const listed = yield* kernel.invoke(vcsPullRequestOverview, { root: '/repos/project', state: 'all' })
        assert.strictEqual(listed.root, '/repos/project')
        assert.strictEqual(listed.slug, 'example/project')
        assert.strictEqual(listed.rows.length, 2)
        assert.deepInclude(listed.rows[0] ?? {}, {
          number: 7,
          state: 'merged',
          draft: false,
          author: 'alice',
          head: 'topic',
          base: 'main',
          headCommit: 'abc123',
          mergeCommit: 'def456',
          additions: 12,
          deletions: 3,
          checks: 'failing',
          failingChecks: ['unit tests'],
          reviewDecision: 'CHANGES_REQUESTED',
          updatedAt: 1_700_000_100_000,
          mergedAt: 1_700_000_200_000,
        })
        assert.deepInclude(listed.rows[1] ?? {}, {
          number: 8,
          state: 'open',
          draft: true,
          author: null,
          checks: 'none',
          failingChecks: [],
          reviewDecision: null,
          updatedAt: 1_700_000_300_000,
          mergedAt: null,
        })
        assert.notInclude(JSON.stringify(listed), 'fixture-token-never-printed')
      }).pipe(Effect.provide(Layer.merge(services(), Layer.succeed(Secrets, token)))),
    20_000,
  )

  it.live(
    'serves a cached answer within maxAge, keyed by root and state, and reads the forge again otherwise',
    () =>
      Effect.gen(function* () {
        const http = fakeHttp(() => ({ status: 200, body: { data: { repository: { pullRequests: { nodes: [ghDraftNode] } } } } }))
        const spawner = answering(asked => jjRepo(asked, '/repos/project', 'git@github.com:example/project.git'))
        const kernel = yield* makeRepositoryKernel({ spawner, pullRequests: { github: { secret: 'secret:GITHUB' }, http: http.client } })
        const first = yield* kernel.invoke(vcsPullRequestOverview, { root: '/repos/project', maxAge: 60_000 })
        assert.strictEqual(http.requests.length, 1)
        // Default state is open, so the query asks only for open pull requests.
        // SAFETY: the recorded request body is this test's own JSON, parsed for the GraphQL variables it sent.
        const firstBody = JSON.parse(http.requests[0]?.body ?? '{}') as { variables?: { states?: ReadonlyArray<string> } }
        assert.deepStrictEqual(firstBody.variables?.states, ['OPEN'])
        const second = yield* kernel.invoke(vcsPullRequestOverview, { root: '/repos/project', maxAge: 60_000 })
        assert.strictEqual(http.requests.length, 1)
        assert.deepStrictEqual(second, first)
        // Another state is another cache key.
        const closed = yield* kernel.invoke(vcsPullRequestOverview, { root: '/repos/project', state: 'closed', maxAge: 60_000 })
        assert.strictEqual(http.requests.length, 2)
        assert.strictEqual(typeof closed.readAt, 'number')
        // No maxAge reads the forge again instead of serving the cache.
        const fresh = yield* kernel.invoke(vcsPullRequestOverview, { root: '/repos/project' })
        assert.strictEqual(http.requests.length, 3)
        assert.deepStrictEqual(fresh.rows, first.rows)
      }).pipe(Effect.provide(Layer.merge(services(), Layer.succeed(Secrets, token)))),
    20_000,
  )

  it.live(
    'reads a GitHub pull request detail with body, files and every check',
    () =>
      Effect.gen(function* () {
        const http = fakeHttp(request => {
          if (request.method === 'GET' && request.url === 'https://api.github.com/repos/example/project/pulls/7/files?per_page=100')
            return {
              status: 200,
              headers: { link: '<https://api.github.com/repositories/1/pulls/7/files?per_page=100&page=2>; rel="next"' },
              body: [{ filename: 'src/app.ts', status: 'modified', additions: 10, deletions: 2, changes: 12 }],
            }
          assert.strictEqual(request.url, 'https://api.github.com/graphql')
          // SAFETY: the request body is this test's own JSON, parsed for the GraphQL variables it sent.
          const body = JSON.parse(request.body ?? '{}') as { variables?: { number?: number } }
          assert.strictEqual(body.variables?.number, 7)
          return { status: 200, body: { data: { repository: { pullRequest: { ...ghNode, body: '## Summary\nAdds the tab.' } } } } }
        })
        const spawner = answering(asked => jjRepo(asked, '/repos/project', 'https://github.com/example/project.git'))
        const kernel = yield* makeRepositoryKernel({ spawner, pullRequests: { github: { secret: 'secret:GITHUB' }, http: http.client } })
        const detail = yield* kernel.invoke(vcsPullRequestGet, { root: '/repos/project', number: 7 })
        assert.strictEqual(detail.row.number, 7)
        assert.strictEqual(detail.body, '## Summary\nAdds the tab.')
        assert.deepInclude(detail.files[0] ?? {}, { path: 'src/app.ts', status: 'modified', additions: 10, deletions: 2 })
        assert.isTrue(detail.filesCapped)
        assert.deepInclude(detail.checks[0] ?? {}, {
          name: 'unit tests',
          state: 'failing',
          startedAt: 1_700_000_000_000,
          completedAt: 1_700_000_060_000,
          url: 'https://github.com/example/project/actions/1',
        })
        assert.deepInclude(detail.checks[1] ?? {}, { name: 'lint', state: 'passing', url: null })
      }).pipe(Effect.provide(Layer.merge(services(), Layer.succeed(Secrets, token)))),
    20_000,
  )

  it.live(
    'reads GitLab rows with additions, deletions and checks left unknown instead of zero',
    () =>
      Effect.gen(function* () {
        const http = fakeHttp(request => {
          assert.strictEqual(request.method, 'GET')
          assert.include(request.url, 'https://gitlab.com/api/v4/projects/grp%2Fproj/merge_requests?')
          return {
            status: 200,
            body: [
              {
                iid: 12,
                title: 'Add merge request tab',
                web_url: 'https://gitlab.com/grp/proj/-/merge_requests/12',
                state: 'opened',
                source_branch: 'topic',
                target_branch: 'main',
                sha: 'cafe12',
                draft: false,
                author: { username: 'bob' },
                updated_at: iso(1_700_000_000_000),
                merged_at: null,
              },
              {
                iid: 13,
                title: 'Merged work',
                web_url: 'https://gitlab.com/grp/proj/-/merge_requests/13',
                state: 'merged',
                source_branch: 'other',
                target_branch: 'main',
                sha: null,
                draft: true,
                author: null,
                updated_at: iso(1_700_000_100_000),
                merged_at: iso(1_700_000_200_000),
              },
            ],
          }
        })
        const spawner = answering(asked => jjRepo(asked, '/repos/proj', 'https://gitlab.com/grp/proj.git'))
        const kernel = yield* makeRepositoryKernel({ spawner, pullRequests: { gitlab: { secret: 'secret:GITLAB' }, http: http.client } })
        const listed = yield* kernel.invoke(vcsPullRequestOverview, { root: '/repos/proj', state: 'all' })
        assert.strictEqual(listed.slug, 'grp/proj')
        assert.deepInclude(listed.rows[0] ?? {}, {
          number: 12,
          state: 'open',
          draft: false,
          author: 'bob',
          headCommit: 'cafe12',
          mergeCommit: null,
          additions: null,
          deletions: null,
          checks: 'unknown',
          failingChecks: [],
          reviewDecision: null,
          updatedAt: 1_700_000_000_000,
          mergedAt: null,
        })
        assert.deepInclude(listed.rows[1] ?? {}, {
          number: 13,
          state: 'merged',
          draft: true,
          author: null,
          headCommit: null,
          additions: null,
          deletions: null,
          checks: 'unknown',
          updatedAt: 1_700_000_100_000,
          mergedAt: 1_700_000_200_000,
        })
      }).pipe(Effect.provide(Layer.merge(services(), Layer.succeed(Secrets, token)))),
    20_000,
  )

  it.live(
    'each forge gets its own token and its own API origin, even with a self-hosted GitLab configured',
    () =>
      Effect.gen(function* () {
        const http = fakeHttp(request =>
          request.url.startsWith('https://api.github.com/')
            ? { status: 200, body: { data: { repository: { pullRequests: { nodes: [] } } } } }
            : { status: 200, body: [] },
        )
        const kernel = yield* makeRepositoryKernel({
          spawner: answering(
            asked => jjRepo(asked, '/repos/hub', 'git@github.com:example/project.git') ?? jjRepo(asked, '/repos/lab', 'git@gitlab.example:grp/proj.git'),
          ),
          pullRequests: {
            github: { secret: 'secret:GITHUB' },
            gitlab: { secret: 'secret:GITLAB', apiBase: 'https://gitlab.example/api/v4' },
            http: http.client,
          },
        })
        yield* kernel.invoke(vcsPullRequestOverview, { root: '/repos/hub' })
        yield* kernel.invoke(vcsPullRequestOverview, { root: '/repos/lab' })
        assert.deepStrictEqual(
          http.requests.map(request => ({ host: new URL(request.url).host, credentials: request.credentials })),
          [
            { host: 'api.github.com', credentials: ['Bearer fixture-token-of-secret:GITHUB'] },
            { host: 'gitlab.example', credentials: ['fixture-token-of-secret:GITLAB'] },
          ],
        )
      }).pipe(Effect.provide(Layer.merge(services(), Layer.succeed(Secrets, token)))),
    20_000,
  )

  it.live(
    'a GitLab repository without a GitLab token refuses with the GitLab command, and the GitHub token is never sent',
    () =>
      Effect.gen(function* () {
        const http = fakeHttp(() => ({ status: 200, body: [] }))
        const kernel = yield* makeRepositoryKernel({
          spawner: answering(asked => jjRepo(asked, '/repos/lab', 'https://gitlab.com/grp/proj.git')),
          pullRequests: { github: { secret: 'secret:GITHUB' }, http: http.client },
        })
        const refused = yield* Effect.result(kernel.invoke(vcsPullRequestOverview, { root: '/repos/lab' }))
        if (refused._tag !== 'Failure') assert.fail('a GitLab repository without a GitLab token must refuse')
        assert.propertyVal(refused.failure, 'reason', 'noToken')
        assert.include(refused.failure.message, 'Pull requests need a GitLab token')
        assert.include(refused.failure.hint, 'notre config set workspace.pullRequests.gitlab.secret secret:GITLAB')
        assert.deepStrictEqual(http.requests, [])
      }).pipe(Effect.provide(Layer.merge(services(), Layer.succeed(Secrets, token)))),
    20_000,
  )

  it.live(
    'refuses listing and detail without a configured token, naming the config command',
    () =>
      Effect.gen(function* () {
        const kernel = yield* makeRepositoryKernel({
          spawner: answering(asked => jjRepo(asked, '/repos/project', 'git@github.com:example/project.git')),
        })
        const refused = yield* Effect.result(kernel.invoke(vcsPullRequestOverview, { root: '/repos/project' }))
        if (refused._tag !== 'Failure') assert.fail('a missing token must refuse')
        assert.strictEqual(refused.failure._tag, 'PullRequestRefused')
        assert.include(refused.failure.message, 'Pull requests need a GitHub token')
        assert.propertyVal(refused.failure, 'reason', 'noToken')
        assert.include(refused.failure.hint, pullRequestsConfigCommand)
        const detail = yield* Effect.result(kernel.invoke(vcsPullRequestGet, { root: '/repos/project', number: 7 }))
        if (detail._tag !== 'Failure') assert.fail('a missing token must refuse the detail too')
        assert.strictEqual(detail.failure._tag, 'PullRequestRefused')
        assert.include(detail.failure.hint, pullRequestsConfigCommand)
      }).pipe(Effect.provide(Layer.merge(services(), Layer.succeed(Secrets, token)))),
    20_000,
  )

  it.live(
    'a repository with no origin remote refuses as noRemote before asking for a token, while a GitHub remote without a token stays noToken',
    () =>
      Effect.gen(function* () {
        const noRemote = yield* makeRepositoryKernel({
          spawner: answering(asked => {
            if (asked.program !== 'jj' || asked.cwd !== '/repos/project') return undefined
            if (asked.args.includes('root')) return { stdout: '/repos/project\n' }
            if (asked.args.includes('git') && asked.args.includes('remote') && asked.args.includes('list')) return { stdout: '' }
            return undefined
          }),
        })
        const refused = yield* Effect.result(noRemote.invoke(vcsPullRequestOverview, { root: '/repos/project' }))
        if (refused._tag !== 'Failure') assert.fail('a repository with no remote must refuse')
        assert.strictEqual(refused.failure._tag, 'PullRequestRefused')
        assert.propertyVal(refused.failure, 'reason', 'noRemote')
        assert.include(refused.failure.message, 'no origin remote')
        assert.notInclude(refused.failure.hint, 'pullRequests.github.secret')
        const detail = yield* Effect.result(noRemote.invoke(vcsPullRequestGet, { root: '/repos/project', number: 7 }))
        if (detail._tag !== 'Failure') assert.fail('a repository with no remote must refuse the detail too')
        assert.propertyVal(detail.failure, 'reason', 'noRemote')

        const searched = yield* noRemote.invoke(vcsPullRequestSearch, { query: 'bug', roots: ['/repos/project'] })
        assert.strictEqual(searched.hits.length, 0)
        assert.include(searched.unread[0]?.reason, 'no origin remote')

        const withRemote = yield* makeRepositoryKernel({
          spawner: answering(asked => jjRepo(asked, '/repos/project', 'git@github.com:example/project.git')),
        })
        const noToken = yield* Effect.result(withRemote.invoke(vcsPullRequestOverview, { root: '/repos/project' }))
        if (noToken._tag !== 'Failure') assert.fail('a GitHub remote without a token must refuse')
        assert.propertyVal(noToken.failure, 'reason', 'noToken')
        assert.include(noToken.failure.hint, pullRequestsConfigCommand)
      }).pipe(Effect.provide(Layer.merge(services(), Layer.succeed(Secrets, token)))),
    20_000,
  )

  it.live(
    'search gathers hits from readable repositories and puts a refusing repository in unread with its next step',
    () =>
      Effect.gen(function* () {
        const http = fakeHttp(request => {
          const url = new URL(request.url)
          assert.strictEqual(url.pathname, '/search/issues')
          const query = url.searchParams.get('q') ?? ''
          if (query.includes('repo:beta/two')) return { status: 403, body: { message: 'Resource not accessible' } }
          assert.include(query, 'repo:alpha/one')
          assert.include(query, 'is:pr')
          return {
            status: 200,
            body: {
              total_count: 1,
              incomplete_results: false,
              items: [
                {
                  number: 4,
                  title: 'Fix the bug',
                  html_url: 'https://github.com/alpha/one/pull/4',
                  state: 'open',
                  user: { login: 'carol' },
                  updated_at: iso(1_700_000_400_000),
                  pull_request: { merged_at: null },
                },
              ],
            },
          }
        })
        const spawner = answering(asked => {
          if (asked.cwd === '/repos/a') return jjRepo(asked, '/repos/a', 'git@github.com:alpha/one.git')
          if (asked.cwd === '/repos/b') return jjRepo(asked, '/repos/b', 'git@github.com:beta/two.git')
          return undefined
        })
        const kernel = yield* makeRepositoryKernel({ spawner, pullRequests: { github: { secret: 'secret:GITHUB' }, http: http.client } })
        const found = yield* kernel.invoke(vcsPullRequestSearch, { query: 'bug', roots: ['/repos/a', '/repos/b'] })
        assert.strictEqual(found.hits.length, 1)
        assert.deepInclude(found.hits[0] ?? {}, {
          root: '/repos/a',
          project: 'a',
          number: 4,
          title: 'Fix the bug',
          state: 'open',
          author: 'carol',
          url: 'https://github.com/alpha/one/pull/4',
          updatedAt: 1_700_000_400_000,
        })
        assert.strictEqual(found.unread.length, 1)
        assert.strictEqual(found.unread[0]?.root, '/repos/b')
        assert.include(found.unread[0]?.reason, 'GitHub refused the token (403)')
        assert.include(found.unread[0]?.hint, 'notre secrets set GITHUB')

        // A missing token is reported per repository in unread, never as zero matches.
        const offline = yield* makeRepositoryKernel({
          spawner: answering(asked => jjRepo(asked, '/repos/a', 'git@github.com:alpha/one.git')),
        })
        const untokened = yield* offline.invoke(vcsPullRequestSearch, { query: 'bug', roots: ['/repos/a'] })
        assert.strictEqual(untokened.hits.length, 0)
        assert.strictEqual(untokened.unread.length, 1)
        assert.include(untokened.unread[0]?.reason, 'Pull requests need a GitHub token')
        assert.include(untokened.unread[0]?.hint, pullRequestsConfigCommand)
      }).pipe(Effect.provide(Layer.merge(services(), Layer.succeed(Secrets, token)))),
    20_000,
  )

  it.live(
    'search drops hits of another repository and keeps the newest hits across repositories within the limit',
    () =>
      Effect.gen(function* () {
        const item = (slug: string, number: number, updatedAt: number) => ({
          number,
          title: `Bug ${number}`,
          html_url: `https://github.com/${slug}/pull/${number}`,
          state: 'open',
          user: { login: 'carol' },
          updated_at: iso(updatedAt),
          pull_request: { merged_at: null },
        })
        const http = fakeHttp(request => {
          const query = new URL(request.url).searchParams.get('q') ?? ''
          const items = query.includes('repo:alpha/one is:pr')
            ? [item('Alpha/One', 1, 1_700_000_100_000), item('alpha/one', 2, 1_700_000_200_000), item('other/x', 9, 1_700_000_900_000)]
            : [item('beta/two', 3, 1_700_000_300_000)]
          return { status: 200, body: { total_count: items.length, incomplete_results: false, items } }
        })
        const spawner = answering(
          asked => jjRepo(asked, '/repos/a', 'https://github.com/alpha/one.git') ?? jjRepo(asked, '/repos/b', 'https://github.com/beta/two.git'),
        )
        const kernel = yield* makeRepositoryKernel({ spawner, pullRequests: { github: { secret: 'secret:GITHUB' }, http: http.client } })
        const found = yield* kernel.invoke(vcsPullRequestSearch, { query: 'bug repo:other/x', roots: ['/repos/a', '/repos/b'], limit: 2 })
        assert.deepStrictEqual(
          found.hits.map(hit => [hit.root, hit.number]),
          [
            ['/repos/b', 3],
            ['/repos/a', 2],
          ],
        )
        assert.deepStrictEqual(found.unread, [])
      }).pipe(Effect.provide(Layer.merge(services(), Layer.succeed(Secrets, token)))),
    20_000,
  )

  it.live(
    'lastFetch reads the newest jj fetch operation, reports never fetched as null, and reads git FETCH_HEAD mtime',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const opLog = `import git refs\t1798303436.953\nfetch from git remote(s) origin\t1798303701.250\nsnapshot working copy\t1798303436.877\n`
        const gitRepository = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-last-fetch-' })
        const fetchedGit = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-last-fetch-git-' })
        yield* fs.makeDirectory(path.join(fetchedGit, '.git'), { recursive: true })
        const fetchHead = path.join(fetchedGit, '.git', 'FETCH_HEAD')
        yield* fs.writeFileString(fetchHead, '0123456789abcdef\t\tbranch\n')
        yield* fs.utimes(fetchHead, 1_700_000_000, 1_700_000_000)
        const spawner = answering(asked => {
          if (asked.program === 'jj' && asked.cwd === '/repos/fetched') {
            if (asked.args.includes('root')) return { stdout: '/repos/fetched\n' }
            if (asked.args.includes('op')) return { stdout: opLog }
          }
          if (asked.program === 'jj' && asked.cwd === '/repos/never') {
            if (asked.args.includes('root')) return { stdout: '/repos/never\n' }
            if (asked.args.includes('op')) return { stdout: `snapshot working copy\t1798303436.877\n` }
          }
          if (asked.program === 'jj' && asked.args.includes('root')) return { code: 1, stderr: 'Error: There is no jj repo in "."\n' }
          if (asked.program === 'git' && asked.args.join(' ') === 'rev-parse --show-toplevel') return { stdout: `${asked.cwd}\n` }
          if (asked.program === 'git' && asked.args.includes('--git-common-dir')) return { stdout: `${asked.cwd}/.git\n${asked.cwd}/.git\n` }
          return undefined
        })
        const kernel = yield* makeRepositoryKernel({ spawner })
        const fetched = yield* kernel.invoke(vcsLastFetch, { root: '/repos/fetched' })
        assert.deepStrictEqual(fetched, { root: '/repos/fetched', vcs: 'jj', at: 1_798_303_701_250, source: 'jj-op-log' })
        const never = yield* kernel.invoke(vcsLastFetch, { root: '/repos/never' })
        assert.deepStrictEqual(never, { root: '/repos/never', vcs: 'jj', at: null, source: 'none' })
        const gitFetched = yield* kernel.invoke(vcsLastFetch, { root: fetchedGit })
        assert.deepStrictEqual(gitFetched, { root: fetchedGit, vcs: 'git', at: 1_700_000_000_000, source: 'git-fetch-head' })
        const gitNever = yield* kernel.invoke(vcsLastFetch, { root: gitRepository })
        assert.deepStrictEqual(gitNever, { root: gitRepository, vcs: 'git', at: null, source: 'none' })
      }).pipe(Effect.provide(Layer.merge(services(), Layer.succeed(Secrets, token)))),
    20_000,
  )

  it.live(
    'contract: the jj op-log template reads a real fetch operation from real jj',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-real-fetch-' })
        const git = yield* makeGit({
          command: yield* executable('git'),
          environment: {
            ...jjEnvironment,
            GIT_AUTHOR_NAME: 'Notrecode Test',
            GIT_AUTHOR_EMAIL: 'test@notrecode.local',
            GIT_COMMITTER_NAME: 'Notrecode Test',
            GIT_COMMITTER_EMAIL: 'test@notrecode.local',
          },
        })
        const jj = yield* makeJj({ command: yield* executable('jj'), environment: jjEnvironment })
        const origin = path.join(root, 'origin')
        yield* git.text(['init', '-q', '-b', 'main', origin], { cwd: root })
        yield* fs.writeFileString(path.join(origin, 'README.md'), 'origin\n')
        yield* git.text(['add', '-A'], { cwd: origin })
        yield* git.text(['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'origin'], { cwd: origin })
        const repo = path.join(root, 'repo')
        yield* fs.makeDirectory(repo, { recursive: true })
        yield* jj.text(['git', 'init'], { cwd: repo })
        yield* jj.text(['git', 'remote', 'add', 'origin', origin], { cwd: repo })
        yield* jj.text(['git', 'fetch'], { cwd: repo })
        const last = yield* readLastFetch({ jj, git, fs, path }, { root: repo, vcs: 'jj' })
        assert.strictEqual(last.root, repo)
        assert.strictEqual(last.vcs, 'jj')
        assert.strictEqual(last.source, 'jj-op-log')
        if (last.at === null) assert.fail('real jj recorded a fetch operation, so at must be a time')
        assert.isTrue(Number.isInteger(last.at))
        assert.isTrue(last.at > 0)
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'contract: a real git worktree reports the newest fetch of its own folder and the main one',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-worktree-fetch-' }))
        const git = yield* makeGit({
          command: yield* executable('git'),
          environment: {
            ...jjEnvironment,
            GIT_AUTHOR_NAME: 'Notrecode Test',
            GIT_AUTHOR_EMAIL: 'test@notrecode.local',
            GIT_COMMITTER_NAME: 'Notrecode Test',
            GIT_COMMITTER_EMAIL: 'test@notrecode.local',
          },
        })
        const jj = yield* makeJj({ command: yield* executable('jj'), environment: jjEnvironment })
        const main = path.join(root, 'main')
        const worktree = path.join(root, 'worktree')
        yield* git.text(['init', '-q', '-b', 'main', main], { cwd: root })
        yield* git.text(['-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'first'], { cwd: main })
        yield* git.text(['worktree', 'add', '-q', '-b', 'topic', worktree], { cwd: main })
        const read = readLastFetch({ jj, git, fs, path }, { root: worktree, vcs: 'git' })
        assert.deepStrictEqual(yield* read, { root: worktree, vcs: 'git', at: null, source: 'none' })

        const mainHead = path.join(main, '.git', 'FETCH_HEAD')
        yield* fs.writeFileString(mainHead, '')
        yield* fs.utimes(mainHead, 1_700_000_000, 1_700_000_000)
        assert.strictEqual((yield* read).at, 1_700_000_000_000)

        yield* git.text(['fetch', '-q', main], { cwd: worktree })
        const ownHead = path.join(main, '.git', 'worktrees', 'worktree', 'FETCH_HEAD')
        yield* fs.utimes(ownHead, 1_700_000_500, 1_700_000_500)
        assert.strictEqual((yield* read).at, 1_700_000_500_000)
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )
})

describe('repository pull request exposures', () => {
  const operations = workspacePlugin().operations ?? []
  const expand = (expose: ReadonlyArray<string>) => exposureOf({ expose, operations })
  const family = ['vcs.pullRequest.overview', 'vcs.pullRequest.get', 'vcs.pullRequest.search', 'vcs.pullRequest.merge'] as const

  it('serves the pull request reads and the merge only to @admin, never to a @default token', () => {
    for (const operation of family) {
      assert.notInclude(expand(['@default']), operation, `${operation} reveals forge data, so a @default token is refused`)
      assert.notInclude(expand(['@ui']), operation, `${operation} is not served to @ui alone`)
      assert.notInclude(expand(['@guest']), operation, `${operation} is outside the @guest ceiling`)
      assert.include(expand(['@admin']), operation, `@admin serves ${operation}`)
    }
  })

  it('serves vcs.lastFetch to @ui like vcs.log, and never to @default or @admin alone', () => {
    assert.include(expand(['@ui']), 'vcs.lastFetch')
    assert.include(expand(['@ui']), 'vcs.log')
    assert.notInclude(expand(['@default']), 'vcs.lastFetch')
    assert.notInclude(expand(['@admin']), 'vcs.lastFetch')
    assert.notInclude(expand(['@guest']), 'vcs.lastFetch')
  })
})

const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
const pngBase64 = 'iVBORw0KGgoAAAAA'
const notFound: HttpAnswer = { status: 404, body: { message: 'Not Found' } }
const redirectTo = (location: string): HttpAnswer => ({ status: 302, body: '', headers: { location } })

/** Reads one picture from a repository whose forge answers `replies` by address, and 404 for the rest. */
const readImage = (remote: string, url: string, replies: Readonly<Record<string, HttpAnswer>>) =>
  Effect.gen(function* () {
    const http = fakeHttp(request => replies[request.url] ?? notFound)
    const kernel = yield* makeRepositoryKernel({
      spawner: answering(asked => jjRepo(asked, '/repos/project', remote)),
      pullRequests: { github: { secret: 'secret:GITHUB' }, gitlab: { secret: 'secret:GITLAB' }, http: http.client },
    })
    const result = yield* Effect.result(kernel.invoke(vcsPullRequestImage, { root: '/repos/project', url }))

    return { result, requests: http.requests.map(({ url, credentials }) => ({ url, credentials })) }
  })

describe('vcs.pullRequest.image', () => {
  const github = 'git@github.com:example/project.git'
  const gitlab = 'https://gitlab.com/grp/proj.git'
  const attached = 'https://github.com/user-attachments/assets/0b6c1d7e'
  const drawn = { mediaType: 'image/png' as const, base64: pngBase64 }

  it.effect('reads a GitHub attachment through its redirect, never with the token', () =>
    Effect.gen(function* () {
      const stored = 'https://github-production-user-asset-6210df.s3.amazonaws.com/1/shot.png?X-Amz-Signature=fixture'
      const { result, requests } = yield* readImage(github, attached, { [attached]: redirectTo(stored), [stored]: { status: 200, body: png } })
      assert.deepStrictEqual(result, Result.succeed(drawn))
      assert.deepStrictEqual(requests, [
        { url: attached, credentials: [] },
        { url: stored, credentials: [] },
      ])
    }).pipe(Effect.provide(Layer.merge(services(), Layer.succeed(Secrets, token)))),
  )

  it.effect('reads a private repository’s own file through the API, the only address the token goes to', () =>
    Effect.gen(function* () {
      const api = 'https://api.github.com/repos/example/project/contents/docs/a%20b.png?ref=abc123'
      const { result, requests } = yield* readImage(github, 'https://github.com/example/project/blob/abc123/docs/a%20b.png?raw=true', {
        [api]: { status: 200, body: png },
      })
      assert.deepStrictEqual(result, Result.succeed(drawn))
      assert.deepStrictEqual(requests, [
        { url: 'https://github.com/example/project/raw/abc123/docs/a%20b.png?raw=true', credentials: [] },
        { url: api, credentials: ['Bearer fixture-token-of-secret:GITHUB'] },
      ])
    }).pipe(Effect.provide(Layer.merge(services(), Layer.succeed(Secrets, token)))),
  )

  it.effect('refuses every other address without asking it: another site, plain http, a redirect that leaves GitHub', () =>
    Effect.gen(function* () {
      for (const url of [
        'https://elsewhere.example/x.png',
        'http://github.com/a.png',
        'https://github.com.elsewhere.example/x.png',
        'https://github.com:8443/x.png',
        '/uploads/a/b.png',
        'http://169.254.169.254/x.png',
      ]) {
        const { result, requests } = yield* readImage(github, url, {})
        assert.isTrue(Result.isFailure(result), url)
        assert.deepStrictEqual(requests, [], url)
      }
      const away = yield* readImage(github, attached, { [attached]: redirectTo('http://127.0.0.1/x.png') })
      assert.isTrue(Result.isFailure(away.result))
      assert.strictEqual(away.requests.length, 1)
    }).pipe(Effect.provide(Layer.merge(services(), Layer.succeed(Secrets, token)))),
  )

  it.effect('refuses a file that is no picture, whatever it says it is', () =>
    Effect.gen(function* () {
      const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>')
      const { result } = yield* readImage(github, attached, { [attached]: { status: 200, body: svg, headers: { 'content-type': 'image/png' } } })
      assert.include(Result.isFailure(result) ? result.failure.message : '', 'not a PNG, JPEG, GIF or WebP')
    }).pipe(Effect.provide(Layer.merge(services(), Layer.succeed(Secrets, token)))),
  )

  it.effect('reads what a GitLab project keeps through its API: an upload, relative or absolute, and a file', () =>
    Effect.gen(function* () {
      const upload = 'https://gitlab.com/api/v4/projects/grp%2Fproj/uploads/0123abcd/shot.png'
      const file = 'https://gitlab.com/api/v4/projects/grp%2Fproj/repository/files/docs%2Fshot.png/raw?ref=main'
      for (const [url, api] of [
        ['/uploads/0123abcd/shot.png', upload],
        ['https://gitlab.com/grp/proj/uploads/0123abcd/shot.png', upload],
        ['https://gitlab.com/-/project/12/uploads/0123abcd/shot.png', upload],
        ['https://gitlab.com/grp/proj/-/raw/main/docs/shot.png', file],
      ] as const) {
        const { result, requests } = yield* readImage(gitlab, url, { [api]: { status: 200, body: png } })
        assert.deepStrictEqual(result, Result.succeed(drawn), url)
        assert.deepStrictEqual(requests, [{ url: api, credentials: ['fixture-token-of-secret:GITLAB'] }], url)
      }
    }).pipe(Effect.provide(Layer.merge(services(), Layer.succeed(Secrets, token)))),
  )

  it.effect('never follows a GitLab redirect with the token, and asks nothing for another project’s file', () =>
    Effect.gen(function* () {
      const upload = 'https://gitlab.com/api/v4/projects/grp%2Fproj/uploads/0123abcd/shot.png'
      const moved = yield* readImage(gitlab, '/uploads/0123abcd/shot.png', { [upload]: redirectTo('https://elsewhere.example/shot.png') })
      assert.isTrue(Result.isFailure(moved.result))
      assert.strictEqual(moved.requests.length, 1)
      const other = yield* readImage(gitlab, 'https://gitlab.com/grp/other/uploads/0123abcd/shot.png', {})
      assert.isTrue(Result.isFailure(other.result))
      assert.deepStrictEqual(other.requests, [])
    }).pipe(Effect.provide(Layer.merge(services(), Layer.succeed(Secrets, token)))),
  )
})

/** What a read or a merge runs on: the services above, and a secret store that answers a fixture token. */
const served = () => Layer.merge(services(), Layer.succeed(Secrets, token))

/** A repository whose forge answers `reply`, and the calls it got. */
const forgeOf = (remote: string, reply: Parameters<typeof fakeHttp>[0]) =>
  Effect.gen(function* () {
    const http = fakeHttp(reply)
    const kernel = yield* makeRepositoryKernel({
      spawner: answering(asked => jjRepo(asked, '/repos/project', remote)),
      pullRequests: { github: { secret: 'secret:GITHUB' }, gitlab: { secret: 'secret:GITLAB' }, http: http.client },
    })

    return { kernel, requests: http.requests }
  })

const githubRemote = 'git@github.com:example/project.git'
const gitlabRemote = 'https://gitlab.com/grp/proj.git'
const openNode = { ...ghDraftNode, isDraft: false, body: '', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' }
const squashFirst = {
  viewerPermission: 'WRITE',
  viewerDefaultMergeMethod: 'SQUASH',
  mergeCommitAllowed: true,
  squashMergeAllowed: true,
  rebaseMergeAllowed: false,
}

/** What a case changes on the open pull request GitHub answers. */
interface NodeChange {
  readonly state?: string
  readonly isDraft?: boolean
  readonly mergeable?: string
  readonly mergeStateStatus?: string | null
  readonly reviewDecision?: string
  readonly mergedAt?: string
}

/** What a GitHub pull request's page is told about merging it. */
const githubMerge = (node: NodeChange, rules: Partial<typeof squashFirst> = {}) =>
  Effect.gen(function* () {
    const { kernel } = yield* forgeOf(githubRemote, request =>
      request.url.endsWith('/graphql')
        ? { status: 200, body: { data: { repository: { ...squashFirst, ...rules, pullRequest: { ...openNode, ...node } } } } }
        : { status: 200, body: [] },
    )
    const { merge } = yield* kernel.invoke(vcsPullRequestGet, { root: '/repos/project', number: 8 })

    return merge
  })

const mergeRequest = {
  iid: 12,
  title: 'Count tax once',
  web_url: 'https://gitlab.com/grp/proj/-/merge_requests/12',
  state: 'opened',
  draft: false,
  source_branch: 'topic',
  target_branch: 'main',
  sha: 'abc123',
  updated_at: iso(1_700_000_100_000),
  merged_at: null,
  description: '',
  detailed_merge_status: 'mergeable',
  user: { can_merge: true },
  head_pipeline: { id: 90, project_id: 5, status: 'running', web_url: 'https://gitlab.com/grp/proj/-/pipelines/90' },
  changes: [
    { old_path: 'src/a.ts', new_path: 'src/a.ts', new_file: false, deleted_file: false, renamed_file: false, diff: '@@ -1,2 +1,3 @@\n a\n-b\n+c\n+d\n' },
    { old_path: 'big.json', new_path: 'big.json', new_file: false, deleted_file: false, renamed_file: false, diff: '', too_large: true },
  ],
}
const api = 'https://gitlab.com/api/v4/projects'

describe('whether a pull request can be merged', () => {
  it.effect('says ready with the methods GitHub allows, this account’s own first, and what is in the way otherwise', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* githubMerge({}), { state: 'ready', reason: null, methods: ['squash', 'merge'] })
      assert.strictEqual((yield* githubMerge({ mergeStateStatus: 'UNSTABLE' }))?.state, 'ready')
      assert.strictEqual((yield* githubMerge({ mergeStateStatus: 'UNKNOWN', mergeable: 'UNKNOWN' }))?.state, 'checking')
      assert.strictEqual((yield* githubMerge({ mergeStateStatus: null }))?.state, 'unknown')
      const blocked = [
        [{ isDraft: true }, {}, 'still a draft'],
        [{ mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }, {}, 'conflicts with main'],
        [{ mergeStateStatus: 'BEHIND' }, {}, 'behind main'],
        [{ mergeStateStatus: 'BLOCKED', reviewDecision: 'REVIEW_REQUIRED' }, {}, 'needs an approving review'],
        [{}, { viewerPermission: 'READ' }, 'may not merge here'],
      ] as const
      for (const [node, rules, reason] of blocked) {
        const merge = yield* githubMerge(node, rules)
        assert.strictEqual(merge?.state, 'blocked', reason)
        assert.include(merge?.reason, reason)
      }
      assert.isNull(yield* githubMerge({ state: 'MERGED', mergedAt: iso(1_700_000_200_000) }))
    }).pipe(Effect.provide(served())),
  )

  it.effect('reads a GitLab merge request’s jobs, line counts and squash setting, and a cut diff stays unknown', () =>
    Effect.gen(function* () {
      const { kernel } = yield* forgeOf(gitlabRemote, ({ url }) => {
        if (url === `${api}/5/pipelines/90/jobs?per_page=100`)
          return {
            status: 200,
            body: [
              { name: 'unit', status: 'running', started_at: iso(1_700_000_000_000) },
              { name: 'lint', status: 'failed', allow_failure: true },
              { name: 'deploy', status: 'manual' },
            ],
          }
        if (url === `${api}/grp%2Fproj`) return { status: 200, body: { squash_option: 'default_on' } }
        return { status: 200, body: mergeRequest }
      })
      const detail = yield* kernel.invoke(vcsPullRequestGet, { root: '/repos/project', number: 12 })
      assert.strictEqual(detail.row.checks, 'pending')
      assert.deepStrictEqual(
        detail.checks.map(({ name, state }) => [name, state]),
        [
          ['unit', 'pending'],
          ['lint (allowed to fail)', 'failing'],
        ],
      )
      assert.deepStrictEqual(detail.merge, { state: 'ready', reason: null, methods: ['squash', 'merge'] })
      assert.deepStrictEqual(
        detail.files.map(({ additions, deletions }) => [additions, deletions]),
        [
          [2, 1],
          [null, null],
        ],
      )
    }).pipe(Effect.provide(served())),
  )

  it.effect('keeps a GitLab merge request readable when its jobs and project are not', () =>
    Effect.gen(function* () {
      const { kernel } = yield* forgeOf(gitlabRemote, ({ url }) =>
        url.includes('/merge_requests/') ? { status: 200, body: { ...mergeRequest, detailed_merge_status: 'ci_still_running' } } : notFound,
      )
      const detail = yield* kernel.invoke(vcsPullRequestGet, { root: '/repos/project', number: 12 })
      assert.deepStrictEqual(
        detail.checks.map(({ name, state }) => [name, state]),
        [['Pipeline', 'pending']],
      )
      assert.deepStrictEqual(detail.merge, { state: 'blocked', reason: 'Its pipeline must finish first.', methods: ['merge'] })
    }).pipe(Effect.provide(served())),
  )
})

describe('vcs.pullRequest.merge', () => {
  const input = { root: '/repos/project', number: 8, method: 'squash', headCommit: 'xyz789', confirm: true } as const

  it.effect('merges on GitHub at the commit that was looked at, for a person', () =>
    Effect.gen(function* () {
      const { kernel, requests } = yield* forgeOf(githubRemote, () => ({ status: 200, body: { sha: 'merged1', merged: true } }))
      const merged = yield* kernel.invoke(vcsPullRequestMerge, input).pipe(withInvocation(human('alice')))
      assert.deepStrictEqual(merged, { number: 8, mergeCommit: 'merged1' })
      assert.deepStrictEqual(
        requests.map(({ method, url }) => `${method} ${url}`),
        ['PUT https://api.github.com/repos/example/project/pulls/8/merge'],
      )
      assert.deepStrictEqual(JSON.parse(requests[0]?.body ?? '{}'), { merge_method: 'squash', sha: 'xyz789' })
    }).pipe(Effect.provide(served())),
  )

  it.effect('asks the forge nothing when the caller is not a person', () =>
    Effect.gen(function* () {
      const { kernel, requests } = yield* forgeOf(githubRemote, () => ({ status: 200, body: {} }))
      const refused = yield* Effect.result(kernel.invoke(vcsPullRequestMerge, input).pipe(withInvocation(agent('helper'))))
      assert.isTrue(Result.isFailure(refused))
      assert.lengthOf(requests, 0)
    }).pipe(Effect.provide(served())),
  )

  it.effect('says a moved branch, a rule and a token without the right each in their own words', () =>
    Effect.gen(function* () {
      for (const [status, words] of [
        [409, 'changed since you looked at it'],
        [405, 'Required status check is expected'],
        [403, 'token may not merge here'],
      ] as const) {
        const { kernel } = yield* forgeOf(githubRemote, () => ({ status, body: { message: 'Required status check is expected' } }))
        const refused = yield* Effect.result(kernel.invoke(vcsPullRequestMerge, input).pipe(withInvocation(human('alice'))))
        if (!Result.isFailure(refused)) assert.fail(`${status} must refuse`)
        assert.include(refused.failure.message, words)
      }
    }).pipe(Effect.provide(served())),
  )

  it.effect('merges on GitLab with its squash flag, and refuses a rebase it cannot ask for', () =>
    Effect.gen(function* () {
      const { kernel, requests } = yield* forgeOf(gitlabRemote, () => ({ status: 200, body: { merge_commit_sha: null, squash_commit_sha: 'squashed' } }))
      const merged = yield* kernel.invoke(vcsPullRequestMerge, input).pipe(withInvocation(human('alice')))
      assert.strictEqual(merged.mergeCommit, 'squashed')
      const rebase = yield* Effect.result(kernel.invoke(vcsPullRequestMerge, { ...input, method: 'rebase' }).pipe(withInvocation(human('alice'))))
      assert.isTrue(Result.isFailure(rebase))
      assert.lengthOf(requests, 1)
      assert.strictEqual(requests[0]?.url, `${api}/grp%2Fproj/merge_requests/8/merge`)
      assert.deepStrictEqual(JSON.parse(requests[0]?.body ?? '{}'), { squash: true, sha: 'xyz789' })
    }).pipe(Effect.provide(served())),
  )
})
