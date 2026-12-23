import type * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { usageReport } from '@notrecode/runtime-contracts/usage'
import { type Budget, budgetsPlugin, budgetsStatus } from '@notrecode/budgets'
import { Effect, FileSystem, Path } from 'effect'
import { live, messagesOf, scratch, session, spawns, textOf, threadWith } from './harness.ts'

/**
 * An installation-wide budget on recorded calls: `spent >= limit` is what the admit guard compares for a call that
 * spends nothing itself, so limit 0 is spent and limit 1 is not.
 */
const callsBudget = (limit: number): Budget => ({ id: 'installation-calls', scope: 'installation', metric: 'calls', window: 'day', limit })

interface Probe {
  readonly dirs: Effect.Success<typeof scratch>
  /** The marker the CLI writes as its first act: a file that exists only once a process was started. */
  readonly marker: string
  readonly fileSystem: FileSystem.FileSystem
}

/**
 * One case on a real installation: the fake CLI is a probe that writes a marker file before it hands the same process
 * over to the shared fixture, so a run that never spawns a CLI leaves no marker. Budgets is loaded next to the external
 * runtime and its kind, and the same probe serves both cases: only the budget's limit differs.
 */
const probe = <A, E>(limit: number, use: (input: Probe) => Effect.Effect<A, E, Kernel | NodeServices.NodeServices>) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const marker = path.join(dirs.workspace, 'cli-started.marker')
    const cli = path.join(dirs.workspace, 'marker-cli.mjs')
    const fixture = yield* path.toFileUrl(dirs.fakeCli)
    yield* fileSystem.writeFileString(
      cli,
      [
        '// A stand-in provider CLI that proves it started: it writes its marker file first, then runs the shared fixture.',
        "const fileSystem = process.getBuiltinModule('fs')",
        `fileSystem.writeFileSync(${JSON.stringify(marker)}, 'started\\n')`,
        `await import(${JSON.stringify(fixture.href)})`,
        '',
      ].join('\n'),
    )
    return yield* session(
      { ...dirs, fakeCli: cli, mode: 'claude', plugins: [budgetsPlugin({ budgets: [callsBudget(limit)] })] },
      use({ dirs, marker, fileSystem }),
    )
  })

describe('budgets and external agent turns', () => {
  live(
    'a spent budget refuses agent.run before the fake CLI process starts',
    () =>
      probe(0, ({ marker, fileSystem }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('do the thing')
          const refused = yield* Effect.flip(kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true }))
          assert.strictEqual(refused._tag, 'OperationDenied')
          const reason = refused._tag === 'OperationDenied' ? refused.reason : ''
          assert.include(reason, 'budget installation-calls (installation): 0 calls of 0 calls spent in this day')
          assert.include(reason, 'notre budgets override installation-calls')

          // The CLI never started, so its marker is absent and the thread carries no turn at all.
          assert.isFalse(yield* fileSystem.exists(marker), 'the refused turn started no CLI process')
          const messages = yield* messagesOf(threadId)
          assert.notInclude(textOf(messages), 'prompt:', 'the CLI posted nothing')
          assert.strictEqual(messages.length, 1, 'the thread has the user message only')
          const usage = yield* kernel.invoke(usageReport, { groupBy: 'thread', thread: threadId })
          assert.strictEqual(usage.groups.length, 0, 'the refused turn recorded no usage')

          const [status] = yield* kernel.invoke(budgetsStatus, { id: 'installation-calls' })
          assert.deepInclude(status, { spent: 0, limit: 0, remaining: 0 })
        }),
      ),
    // Boots the local runtime with every built-in and one external runtime plugin; no process is spawned.
    spawns(0),
  )

  live(
    'the same probe with an unspent budget starts the CLI: the refused case above is the guard, not a broken spawn',
    () =>
      probe(5, ({ marker, fileSystem }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('do the thing')
          const started = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
          assert.isTrue(started.started)
          assert.strictEqual(started.state, 'completed')
          assert.isTrue(yield* fileSystem.exists(marker), 'the CLI process wrote its marker')
          assert.include(textOf(yield* messagesOf(threadId)), 'prompt:do the thing', 'the fixture ran under the marker')
        }),
      ),
    spawns(1),
  )
})
