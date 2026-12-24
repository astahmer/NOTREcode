import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { messagesList, messagesSend, threadsCreate, threadsFork } from '@notrecode/threads/contracts'
import { Effect, Ref, type Scope } from 'effect'
import { agentContext, agentRun, agentTools } from '../src/index.ts'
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

live('the figures of a thread a CLI answers read its newest messages, not its history', () =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const rows = yield* Ref.make(0)
    yield* session(
      { home: dirs.home, workspace: dirs.workspace, agentLoop: { defaultModel: 'scripted/default' }, turns: [], plugins: [rowCounter(rows)] },
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const thread = yield* kernel.invoke(threadsCreate, { title: 'cli history' })
        yield* Effect.forEach(
          Array.from({ length: 60 }, (_, index) => `mirrored ${index} ${'m'.repeat(4_000)}`),
          text => kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }] }),
        )
        const step = { runId: 'cli-run', step: 1, promptThrough: 60, context: { tokens: 50_000, window: 200_000, compactAt: 167_000 } }
        yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Extension', kind: 'agent.step', data: step }] })

        const summary = yield* kernel.invoke(agentContext, { threadId: thread.id, summary: true })
        assert.isAtMost(yield* Ref.getAndSet(rows, 0), 20, 'one page of the newest messages')
        assert.deepStrictEqual(summary.window, { size: 200_000, used: 50_000, percent: 25, compactAt: 167_000 })
        assert.strictEqual(
          summary.breakdown.reduce((total, part) => total + part.tokens, 0),
          50_000,
          'the sections add up to what the CLI sent',
        )

        const full = yield* kernel.invoke(agentContext, { threadId: thread.id })
        assert.isAtLeast(yield* Ref.get(rows), 61, 'the prompt text itself is the whole thread')
        assert.deepStrictEqual({ ...full, system: '', messages: [], tools: [] }, summary, 'both answers name the same figures')
      }),
    )
  }),
)

/** What a CLI leaves on a thread: `count` mirrored messages, then its step with the size it reported. */
const mirrored = (threadId: string, count: number) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    yield* Effect.forEach(
      Array.from({ length: count }, (_, index) => `mirrored ${index}`),
      text => kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text }] }),
    )
    const step = { runId: 'cli-run', step: 1, promptThrough: count, context: { tokens: 50_000, window: 200_000, compactAt: 167_000 } }
    yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Extension', kind: 'agent.step', data: step }] })
  })

live('agent.tools reads the newest messages of a thread only a CLI answered, not its history', () =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const rows = yield* Ref.make(0)
    yield* session(
      { home: dirs.home, workspace: dirs.workspace, agentLoop: { defaultModel: 'scripted/default' }, turns: [], plugins: [rowCounter(rows)] },
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const thread = yield* kernel.invoke(threadsCreate, { title: 'cli tools' })
        yield* mirrored(thread.id, 60)

        const toolset = yield* kernel.invoke(agentTools, { threadId: thread.id })
        assert.isAtMost(yield* Ref.get(rows), 20, 'one page of the newest messages')
        assert.deepStrictEqual(toolset.loaded, [])
      }),
    )
  }),
)

live('agent.tools still names the tools a search loaded before a CLI took the thread over, in a fork too', () =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    yield* session(
      {
        home: dirs.home,
        workspace: dirs.workspace,
        agentLoop: { defaultModel: 'scripted/default', deferred: 'always' },
        turns: [{ toolCalls: [{ name: 'tools_search', params: { query: 'list threads', limit: 3 } }] }, { text: ['done'] }],
      },
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const thread = yield* kernel.invoke(threadsCreate, { title: 'taken over' })
        yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'find a tool' }] })
        yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })
        const { loaded } = yield* kernel.invoke(agentTools, { threadId: thread.id })
        assert.isAbove(loaded.length, 0, 'the search loaded its matches')
        yield* mirrored(thread.id, 30)

        assert.deepStrictEqual((yield* kernel.invoke(agentTools, { threadId: thread.id })).loaded, loaded)
        const fork = yield* kernel.invoke(threadsFork, { threadId: thread.id })
        assert.deepStrictEqual((yield* kernel.invoke(agentTools, { threadId: fork.id })).loaded, loaded, 'a fork has the messages, not the runs')
      }),
    )
  }),
)

live('the short form of agent.context misses a tool loaded before a CLI took over, so its prefix proves nothing', () =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    yield* session(
      {
        home: dirs.home,
        workspace: dirs.workspace,
        agentLoop: { defaultModel: 'scripted/default', deferred: 'always' },
        turns: [{ toolCalls: [{ name: 'tools_search', params: { query: 'list threads', limit: 3 } }] }, { text: ['done'] }],
      },
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const thread = yield* kernel.invoke(threadsCreate, { title: 'taken over' })
        const prefix = (summary: boolean) => Effect.map(kernel.invoke(agentContext, { threadId: thread.id, summary }), report => report.prefix)
        yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'find a tool' }] })
        yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })
        const own = yield* prefix(false)
        assert.deepStrictEqual(yield* prefix(true), own, 'our own agent answered last: both forms read the whole thread')
        yield* mirrored(thread.id, 30)

        assert.deepStrictEqual(yield* prefix(false), own, 'the full form still counts the loaded tool')
        // The swarm compares these hashes between tasks (`readPrefix`). Once this line fails, the short form knows the
        // loaded tools: `readPrefix` may then ask for it, and plan row dbmtr5q8 is done.
        assert.notStrictEqual((yield* prefix(true)).hash, own.hash, 'the short form reads the newest 20 messages only')
      }),
    )
  }),
)
