import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { accountsAdd, accountsObserveRateLimits, aiAccountsPlugin } from '@notrecode/ai-accounts'
import { agentRun } from '@notrecode/agent-loop'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { agent } from '@notrecode/kernel-test/invocation'
import { modelsPlugin, scriptedModels } from '@notrecode/models'
import { type ModelRequest, modelsInvoke } from '@notrecode/models/contracts'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Layer, Path, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { type Budget, budgetsOverride, budgetsPlugin } from '../src/index.ts'
import { alice, session } from './harness.ts'

const ask = (prompt: string): ModelRequest => ({ model: 'scripted/default', messages: [{ role: 'user', content: prompt }] })

/** One micro-dollar per token in and out, the same fake price the harness scripts. */
const fakePrice = { inputPerMillion: 1_000_000, outputPerMillion: 1_000_000 }

const missingCli = {
  claude: { binary: '/nonexistent/claude' },
  codex: { binary: '/nonexistent/codex' },
  opencode: { binary: '/nonexistent/opencode' },
  copilot: { binary: '/nonexistent/copilot' },
}

/** A kernel over a fresh SQLite file with scripted models, ai-accounts (no CLI ever runs) and budgets guarding model calls. */
const kernelWith = (budgets: ReadonlyArray<Budget>, turns: ReadonlyArray<{ readonly text: ReadonlyArray<string> }>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-budgets-override-' })
    const services = yield* Layer.build(Layer.mergeAll(NodeServices.layer, SqlitePlatform.node({ filename: path.join(root, 'budgets.db') })))
    return yield* makeKernel([
      aiAccountsPlugin({ profilesRoot: path.join(root, 'profiles'), cli: missingCli }),
      modelsPlugin({ usage: false }),
      scriptedModels({ price: fakePrice, turns }),
      budgetsPlugin({ operations: ['models.invoke'], budgets }),
    ]).pipe(Effect.provideContext(services))
  }).pipe(Effect.provide(NodeServices.layer))

describe('an override is spent by the call it allowed', () => {
  it.live(
    'a quotaPercent budget lets one model call through per grant, then refuses the next',
    () =>
      Effect.gen(function* () {
        const kernel = yield* kernelWith(
          [{ id: 'claude-plan', scope: 'installation', metric: 'quotaPercent', window: 'total', account: 'cc-a', quotaWindow: 'session', limit: 90 }],
          [{ text: ['allowed'] }, { text: ['again'] }],
        )
        const call = (prompt: string) =>
          kernel.stream(modelsInvoke, ask(prompt)).pipe(
            Stream.flatMap(part => (part._tag === 'TextDelta' ? Stream.make(part.delta) : Stream.empty)),
            Stream.mkString,
            withInvocation(alice),
          )
        yield* kernel.invoke(accountsAdd, { id: 'cc-a', kind: 'claude' })
        yield* kernel.invoke(accountsObserveRateLimits, {
          account: 'cc-a',
          windows: [{ id: 'five_hour', usedPercent: 92, resetsAt: null, status: 'warning' }],
        })
        const overQuota = yield* Effect.result(call('over the plan window'))
        assert.strictEqual(overQuota._tag, 'Failure', 'the plan window is past 90 %: the call is refused')

        // A person lets one call through. It runs and spends the grant, so the next one is refused again.
        const granted = yield* kernel.invoke(budgetsOverride, { id: 'claude-plan' }).pipe(withInvocation(alice))
        assert.strictEqual(granted.granted, 1)
        assert.strictEqual(yield* call('the allowed one'), 'allowed')
        const afterGrant = yield* Effect.result(call('the next one'))
        assert.strictEqual(afterGrant._tag, 'Failure', 'the grant was one-shot: the next call is refused')
      }).pipe(Effect.scoped),
    // Boots a kernel over a fresh SQLite file and migrates three plugins.
    10_000,
  )

  it.effect(
    'a wallMillis budget at 100 % lets one call through per grant, then refuses the next',
    () =>
      session(
        {
          turns: Array.from({ length: 4 }, () => ({ text: ['ok'], usage: { inputTokens: 5, outputTokens: 5 } })),
          budgets: { maxOutputTokens: 16, budgets: [{ id: 'run-wall', scope: 'run', metric: 'wallMillis', window: 'run', limit: 60_000 }] },
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'wallMillis' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'go' }] })
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'worker', wait: true })
          assert.strictEqual(run.state, 'completed', 'the run starts under the wall clock limit')
          const call = (prompt: string) =>
            kernel.stream(modelsInvoke, ask(prompt)).pipe(
              Stream.flatMap(part => (part._tag === 'TextDelta' ? Stream.make(part.delta) : Stream.empty)),
              Stream.mkString,
              withInvocation(agent('agent:run-wall', { correlationId: run.runId, scope: {} })),
            )

          yield* TestClock.adjust('61 seconds')
          const overWall = yield* Effect.result(call('over the wall clock'))
          assert.strictEqual(overWall._tag, 'Failure', 'the run tree has been alive past 60 s: the call is refused')

          // `resume: false`: this test grants the call, it does not ask for the held run to retry.
          const granted = yield* kernel.invoke(budgetsOverride, { id: 'run-wall', resume: false }).pipe(withInvocation(alice))
          assert.strictEqual(granted.granted, 1)
          assert.strictEqual(yield* call('the allowed one'), 'ok')
          const afterGrant = yield* Effect.result(call('the next one'))
          assert.strictEqual(afterGrant._tag, 'Failure', 'the grant was one-shot: the next call is refused')
        }).pipe(Effect.provideService(CurrentInvocation, alice)),
      ),
    // Boots the local runtime (SQLite) and drives one run tree.
    30_000,
  )
})
