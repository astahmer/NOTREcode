import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import type { ModelRequest } from '@notrecode/models/contracts'
import { usageRequests } from '@notrecode/usage/contracts'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, type Scope } from 'effect'
import { agentContext } from '../src/index.ts'
import { agentRun } from '../src/index.ts'
import { PromptPrefix } from '../src/prompt-prefix.ts'
import { scratch, session } from './harness.ts'

const model = 'scripted/default'

/** The prompt bytes a provider cache keys on: the frozen prefix, not the instruction that follows it. */
const prefixHash = (request: ModelRequest) => PromptPrefix.hash(`${request.system ?? ''}\u0000${JSON.stringify(request.tools)}`)

/**
 * Boots the local runtime profile on a temp home as `compaction.test.ts` does (0.06 to 0.35 s on a quiet machine),
 * then compacts a two-turn thread and keeps the summary request. The summary call reports cache reads, so the test can
 * prove its input came from the provider's cache instead of being written again.
 */
const live = <A, E>(name: string, test: () => Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), 10_000)

describe('compaction reuses the thread prefix', () => {
  live('the summary request keeps the thread prefix and its input reads from cache', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const summaryRequests: Array<ModelRequest> = []
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: {
            agents: [{ id: 'default', model, tools: [] }],
            compaction: {
              contextWindow: 1_000,
              threshold: 0.5,
              keepRecentTurns: 1,
              pruneMinChars: 200,
              model: 'scripted/summarizer',
              contextWindows: { 'scripted/summarizer': 1_000_000 },
            },
          },
          turns: [
            { text: ['answer one'] },
            request => {
              summaryRequests.push(request)
              return { text: ['SUMMARY-ONE'], usage: { inputTokens: 60_000, cachedTokens: 54_000, outputTokens: 10 } }
            },
            { text: ['answer two'] },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'cache the summary' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: `FIRST ${'a'.repeat(2_400)}` }] })
          assert.strictEqual((yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })).state, 'completed')
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'second question' }] })
          assert.strictEqual((yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })).state, 'completed')

          const summary = summaryRequests[0]
          assert.isDefined(summary)
          const context = yield* kernel.invoke(agentContext, { threadId: thread.id })
          assert.strictEqual(prefixHash(summary), context.prefix.hash, "the summary sends the thread's own frozen prefix, so its input reads from cache")
          assert.strictEqual(summary?.system, context.system, 'the summarizer no longer sends a system prompt of its own')
          assert.deepStrictEqual(summary?.tools, context.tools, "the thread's tools ride with the prefix")
          assert.deepStrictEqual(summary?.cache, { key: thread.id }, "the summary asks for the thread's cache key, not a cache of its own")

          const asked = summary?.messages.at(-1)
          const instruction = asked?.role === 'user' ? asked.content : ''
          assert.include(instruction, 'FIRST', 'the instruction is appended after the prefix, carrying the transcript to fold')
          assert.include(instruction, 'Summarize this conversation:', 'the summarizer still reads what to do')

          const recorded = yield* kernel.invoke(usageRequests, { thread: thread.id, purpose: 'compaction' })
          assert.strictEqual(recorded.requests.length, 1, 'the summary call is logged as a compaction')
          assert.strictEqual(recorded.requests[0]?.cachedTokens, 54_000, 'the provider served the summary input from its cache')
        }),
      )
    }),
  )
})
