import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Ref, type Scope } from 'effect'
import { agentContext } from '../src/index.ts'
import { scratch, session } from './harness.ts'

/**
 * Seen live: the web's context meter asks `agent.context` on every open and every finished turn, and each read walked the
 * whole thread (31k messages, 500-row pages of about 1 MB): 63 s on a busy host, and every scroll-back page queued
 * behind it. History is append-only per thread, so a second read fetches only what landed since the first.
 */

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), 30_000)

/** Counts the rows every `messages.list` call returns. */
const rowCounter = (rows: Ref.Ref<number>) =>
  definePlugin({
    id: 'fixture-row-counter',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(messagesList).around({
        name: 'row-counter',
        band: 'innermost',
        wrap: next => input => Effect.tap(next(input), page => Ref.update(rows, count => count + page.messages.length)),
      }),
    ]),
  })

live('agent.context reads only the messages that landed since its last read of the thread', () =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const rows = yield* Ref.make(0)
    yield* session(
      { home: dirs.home, workspace: dirs.workspace, agentLoop: { defaultModel: 'scripted/default' }, turns: [], plugins: [rowCounter(rows)] },
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const thread = yield* kernel.invoke(threadsCreate, { title: 'long history' })
        yield* Effect.forEach(
          Array.from({ length: 40 }, (_, index) => `message ${index}`),
          text => kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }] }),
        )

        yield* kernel.invoke(agentContext, { threadId: thread.id, summary: true })
        const first = yield* Ref.getAndSet(rows, 0)
        assert.isAtLeast(first, 40, 'the first read walks the thread')

        yield* kernel.invoke(agentContext, { threadId: thread.id, summary: true })
        assert.isAtMost(yield* Ref.getAndSet(rows, 0), 1, 'nothing new: only the newest known row is read back')

        yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'message 40' }] })
        const report = yield* kernel.invoke(agentContext, { threadId: thread.id })
        assert.isAtMost(yield* Ref.getAndSet(rows, 0), 2, 'one new message: the newest known row and the new one')
        const seen = JSON.stringify(report.messages)
        assert.include(seen, 'message 0')
        assert.include(seen, 'message 40')
      }),
    )
  }),
)
