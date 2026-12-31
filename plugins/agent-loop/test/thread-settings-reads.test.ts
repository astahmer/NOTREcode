import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { configResolve } from '@notrecode/runtime-contracts/config-resolve'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Ref } from 'effect'
import { agentRun } from '../src/index.ts'
import { scratch, session } from './harness.ts'

const model = 'scripted/default'

/** The settings `ThreadSettings.overrides` reads, each only as the thread's own value. */
const threadOnly = new Set(['agent', 'defaultModel', 'modelRoute', 'deferred', 'compaction', 'mode'].map(field => `agent-loop.${field}`))

/** Counts `config.resolve` calls for a thread's own agent-loop overrides, by key. */
const countReads = (counter: Ref.Ref<ReadonlyArray<string>>) =>
  definePlugin({
    id: 'fixture-count-settings',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(configResolve).observe({
        name: 'count',
        tap: event =>
          event._tag === 'Started' && event.input.threadId !== undefined && threadOnly.has(event.input.key)
            ? Ref.update(counter, keys => [...keys, event.input.key])
            : Effect.void,
      }),
    ]),
  })

describe("a turn's thread settings", () => {
  // 2026-12-25: a turn asked all six thread settings four times (24 reads) though its readers use one to three of them.
  it.live(
    'are read once for each field a reader uses, not all six for every reader',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const reads = yield* Ref.make<ReadonlyArray<string>>([])
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            config: true,
            agentLoop: { defaultModel: model },
            turns: [{ text: ['ok'] }],
            plugins: [countReads(reads)],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'settings reads' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'say ok' }] })
            yield* Ref.set(reads, [])
            const ran = yield* kernel.invoke(agentRun, { threadId: thread.id, model, wait: true })
            assert.deepInclude(ran, { started: true, state: 'completed' })
          }),
        )
        // 18 before (three readers, six each); 7 when each names what it reads.
        assert.isAtMost((yield* Ref.get(reads)).length, 7)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )
})
