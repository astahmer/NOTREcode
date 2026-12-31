import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { FileSystem, Path, Effect, type Scope } from 'effect'
import { reviewsList, reviewsMode } from '../src/index.ts'
import { scratch, session, startThread } from './harness.ts'

const live = <A, E>(name: string, body: () => Effect.Effect<A, E, Scope.Scope | NodeServices.NodeServices>) =>
  it.live(name, () => Effect.scoped(Effect.provide(body(), NodeServices.layer)))

describe('review rules read the live configuration', () => {
  live('a per-agent off wins over the global mode even when the plugin generation started with older settings', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* fs.makeDirectory(dirs.home, { recursive: true })
      yield* fs.writeFileString(
        path.join(dirs.home, 'config.json'),
        JSON.stringify({
          plugins: {
            builtin: {
              reviews: { config: { mode: 'human', delegated: 'off', agents: { executor: 'off' } } },
            },
          },
        }),
      )
      // The plugin was built from an older generation that knew only `mode: human`: the live config file holds the
      // per-agent and delegation off rules added later.
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          reviews: { mode: 'human' },
          agentLoop: { agents: [{ id: 'executor', model: 'scripted/default', tools: ['fs.write'] }] },
          turns: [
            { toolCalls: [{ name: 'fs_write', params: { path: 'live.txt', content: 'live\n' } }] },
            { text: ['wrote live.txt'] },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('write live.txt')
          const mode = yield* kernel.invoke(reviewsMode, {
            runId: 'wake-run',
            threadId,
            agent: 'executor',
            startedBy: { id: 'mcp:claude-code', kind: 'mcp' },
            project: dirs.workspace,
            round: 2,
          })
          assert.strictEqual(mode.mode, 'off', 'the live per-agent off rule applies on a wake round')

          const run = yield* kernel.invoke(agentRun, { threadId, agent: 'executor', wait: true })
          assert.strictEqual(run.state, 'completed')
          assert.deepStrictEqual(yield* kernel.invoke(reviewsList, { threadId }), [])
        }),
      )
    }),
  )
})
