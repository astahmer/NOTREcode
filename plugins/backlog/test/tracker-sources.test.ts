import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { makeMemoryRemote } from '@notrecode/outside-sync/testing'
import { runsPlugin } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { defineWorkBackend, workstreamPlugin } from '@notrecode/workstream'
import { WorkstreamFailure, workstreamBackends } from '@notrecode/workstream/contracts'
import { Effect } from 'effect'
import { backlogSources } from '../src/contracts.ts'
import { backlogPlugin } from '../src/plugin.ts'

it.live('each tracker registered once appears in both lists', () =>
  Effect.gen(function* () {
    const remote = yield* makeMemoryRemote()
    const github = { id: 'github:org/repo', kind: 'github', repo: 'org/repo' }
    const linear = { id: 'team', kind: 'linear', team: 'ENG' }
    const tracker = definePlugin({
      id: 'memory-backend',
      version: '1.0.0',
      setup: Effect.succeed(
        defineWorkBackend({
          backend: github,
          pull: input => remote.pull(input),
          write: input => remote.write(input.request).pipe(Effect.mapError(error => new WorkstreamFailure({ message: error.message, hint: error.hint }))),
        }),
      ),
    })
    const kernel = yield* makeKernel([runsPlugin(), workstreamPlugin(), tracker, backlogPlugin({ sources: [linear] })])
    assert.deepStrictEqual(
      (yield* kernel.invoke(workstreamBackends, {})).toSorted((a, b) => a.id.localeCompare(b.id)),
      [github, linear].map(({ id, kind }) => ({ id, kind })),
    )
    assert.deepStrictEqual(
      (yield* kernel.invoke(backlogSources, {})).toSorted((a, b) => a.source.id.localeCompare(b.source.id)),
      [github, linear].map(source => ({ source, lastSync: null, lastError: null })),
    )
  }).pipe(Effect.provide(SqlitePlatform.node({ filename: ':memory:' })), Effect.scoped, Effect.provide(NodeServices.layer)),
)
