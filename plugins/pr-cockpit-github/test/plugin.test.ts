import '@notrecode/pr-cockpit/testing/no-network'
import { describe, expect, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { prCockpitPlugin } from '@notrecode/pr-cockpit'
import { makeScriptedChildProcessSpawner } from '@notrecode/pr-cockpit/testing/scripted-child-process-spawner'
import type { ScriptedProcess, SpawnedCommand } from '@notrecode/pr-cockpit/testing/scripted-child-process-spawner'
import { layerInMemorySqlClient } from '@notrecode/pr-cockpit/testing/node-sqlite-sql-client'
import { Effect, FileSystem, Layer, Schema } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { prCockpitGitHubPlugin } from '../src/plugin.ts'

const projectPath = '/work/octo-repo'
const project = { path: projectPath, name: 'octo-repo', addedAt: null }

const projectsList = defineOperation({
  id: 'projects.list',
  kind: 'query',
  description: 'fixture: the projects PR Cockpit reads',
  input: Schema.Struct({}),
  output: Schema.Struct({ projects: Schema.Array(Schema.Struct({ path: Schema.String, name: Schema.String, addedAt: Schema.NullOr(Schema.Finite) })) }),
})

const projectsPlugin = definePlugin({
  id: 'fixture-projects',
  version: '1.0.0',
  operations: [projectsList],
  setup: Effect.succeed([contribute(projectsList).impl({ name: 'fixture-projects', run: () => Effect.succeed({ projects: [project] }) })]),
})

const pluginStatuses = ['enabled', 'settings-only', 'not-installed', 'disabled', 'failed', 'pending'] as const

const pluginsListFixture = defineOperation({
  id: 'plugins.list',
  kind: 'query',
  description: 'fixture: lists the plugins the code host guidance reads',
  input: Schema.Struct({ query: Schema.optionalKey(Schema.String), onboarding: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String, status: Schema.Literals(pluginStatuses) })),
})

const pluginsInfoFixture = defineOperation({
  id: 'plugins.info',
  kind: 'query',
  description: 'fixture: names the requirements of one plugin for the code host guidance',
  input: Schema.Struct({ id: Schema.String }),
  output: Schema.Struct({ requires: Schema.Array(Schema.String) }),
})

const pluginManagerFixture = definePlugin({
  id: 'fixture-plugin-manager',
  version: '1.0.0',
  operations: [pluginsListFixture, pluginsInfoFixture],
  setup: Effect.succeed([
    contribute(pluginsListFixture).impl({
      name: 'fixture-plugin-manager',
      run: () =>
        Effect.succeed([
          { id: 'pr-cockpit', name: 'PR Cockpit', status: 'enabled' as const },
          { id: 'pr-cockpit-github', name: 'PR Cockpit for GitHub', status: 'disabled' as const },
        ]),
    }),
    contribute(pluginsInfoFixture).impl({
      name: 'fixture-plugin-manager',
      run: input => Effect.succeed({ requires: input.id === 'pr-cockpit-github' ? ['pr-cockpit'] : [] }),
    }),
  ]),
})

const searchNode = {
  number: 7,
  title: 'Add the merge queue',
  url: 'https://github.com/octo-org/octo-repo/pull/7',
  state: 'OPEN',
  isDraft: false,
  createdAt: '2026-12-10T09:00:00Z',
  updatedAt: '2026-12-12T15:30:00Z',
  additions: 120,
  deletions: 8,
  changedFiles: 5,
  headRefName: 'merge-queue',
  baseRefName: 'main',
  isCrossRepository: false,
  headRepositoryOwner: { login: 'octo-org' },
  mergeable: 'MERGEABLE',
  reviewDecision: 'APPROVED',
  author: { login: 'grace', avatarUrl: 'https://avatars.example/grace' },
  repository: { name: 'octo-repo', owner: { login: 'octo-org' } },
  labels: { nodes: [{ name: 'feature', color: 'a2eeef' }] },
  reviewRequests: { nodes: [] },
  commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
}

const RequestBody = Schema.Struct({ query: Schema.optionalKey(Schema.String) })
const decodeRequestBody = Schema.decodeUnknownSync(Schema.fromJsonString(RequestBody))

const makeGitHubFetch = () => {
  const queries: Array<string> = []
  const fetch: typeof globalThis.fetch = async (input, init) => {
    expect(String(input)).toBe('https://api.github.com/graphql')
    const body = decodeRequestBody(String(init?.body ?? '{}'))
    const query = body.query ?? ''
    queries.push(query)
    if (query.includes('PrCockpitForkParent')) {
      return Response.json({ data: { repository: { isFork: false, parent: null } } })
    }
    if (query.includes('PrCockpitViewer')) {
      return Response.json({ data: { viewer: { login: 'ada' } } })
    }
    if (query.includes('PrCockpitPullRequestSearch')) {
      return Response.json({
        data: {
          search: {
            issueCount: 1,
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [searchNode],
          },
        },
      })
    }
    return Response.json({ message: `unexpected query: ${query.slice(0, 60)}` }, { status: 500 })
  }
  return { fetch, queries }
}

const makeGhSpawner = (options: { readonly onGh?: () => ScriptedProcess } = {}) =>
  makeScriptedChildProcessSpawner((command: SpawnedCommand): ScriptedProcess => {
    if (command.command === 'git' && command.args[0] === '-C' && command.args[1] === projectPath) {
      return { _tag: 'Exited', exitCode: 0, stdout: 'https://github.com/octo-org/octo-repo.git\n' }
    }
    if (command.command === 'gh' && command.args.join(' ') === 'auth token --hostname github.com') {
      return options.onGh?.() ?? { _tag: 'Exited', exitCode: 0, stdout: 'gh-token\n' }
    }
    return { _tag: 'NotInstalled' }
  })

const boot = (options: { readonly github: boolean; readonly fetch?: typeof globalThis.fetch }) =>
  Effect.gen(function* () {
    const scripted = makeGhSpawner()
    const services = Layer.mergeAll(FileSystem.layerNoop({}), Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, scripted.spawner), layerInMemorySqlClient)
    const plugins = [
      projectsPlugin,
      pluginManagerFixture,
      prCockpitPlugin,
      ...(options.github ? [prCockpitGitHubPlugin(options.fetch === undefined ? {} : { fetch: options.fetch })] : []),
    ]
    const kernel = yield* makeKernel(plugins).pipe(Effect.provide(services))

    return { kernel, scripted }
  })

describe('the PR Cockpit GitHub plugin', () => {
  it.effect('PR Cockpit and the GitHub plugin list a github.com pull request through scripted gh and fetch', () =>
    Effect.gen(function* () {
      const gitHub = makeGitHubFetch()
      const { kernel, scripted } = yield* boot({ github: true, fetch: gitHub.fetch })

      const output = yield* kernel.invokeEncoded('prCockpit.pullRequests.list', {})
      expect(output).toMatchObject({
        _tag: 'Listed',
        entries: [
          {
            repository: { host: 'github.com', owner: 'octo-org', name: 'octo-repo' },
            number: 7,
            title: 'Add the merge queue',
            state: 'open',
            author: { login: 'grace', avatarUrl: 'https://avatars.example/grace' },
            headBranch: 'merge-queue',
            baseBranch: 'main',
            checksState: 'passing',
            reviewDecision: 'approved',
            involvement: 'other',
          },
        ],
        problems: [],
        totalCount: 1,
      })
      expect(gitHub.queries).toHaveLength(3)
      expect(gitHub.queries.some(query => query.includes('PrCockpitForkParent'))).toBe(true)
      expect(gitHub.queries.some(query => query.includes('PrCockpitViewer'))).toBe(true)
      expect(gitHub.queries.some(query => query.includes('PrCockpitPullRequestSearch'))).toBe(true)
      expect(
        scripted
          .spawned()
          .filter(command => command.command === 'gh')
          .map(command => command.args),
      ).toEqual([['auth', 'token', '--hostname', 'github.com']])
    }).pipe(Effect.scoped),
  )

  it.effect('PR Cockpit alone boots, reports no code host and starts no gh', () =>
    Effect.gen(function* () {
      const { kernel, scripted } = yield* boot({ github: false })

      expect(yield* kernel.invokeEncoded('prCockpit.forges.list', {})).toEqual({ forges: [] })
      const output = yield* kernel.invokeEncoded('prCockpit.pullRequests.list', {})
      expect(output).toMatchObject({
        _tag: 'Listed',
        entries: [],
        totalCount: 0,
        problems: [
          {
            _tag: 'NoCodeHost',
            message:
              'PR Cockpit has no code host to read. Enable PR Cockpit for GitHub with `notre plugins enable pr-cockpit-github` or in Settings › Plugins, then select Refresh.',
          },
        ],
      })
      expect(scripted.spawned().filter(command => command.command === 'gh')).toEqual([])
    }).pipe(Effect.scoped),
  )
})
