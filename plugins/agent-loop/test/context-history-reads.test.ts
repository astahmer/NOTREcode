import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { messagesList, messagesSend, PromptRead, threadsCreate, threadsFork } from '@notrecode/threads/contracts'
import { Deferred, Effect, Fiber, Ref, type Scope } from 'effect'
import { threadMessages } from '../src/context.ts'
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

/** Holds the next `messages.list` call on the armed thread until `release`, and says on `reached` that it waits. */
const heldRead = (armed: Ref.Ref<string | undefined>, reached: Deferred.Deferred<void>, release: Deferred.Deferred<void>, cursor?: number) =>
  definePlugin({
    id: 'fixture-held-read',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(messagesList).around({
        name: 'held-read',
        band: 'innermost',
        wrap: next => input =>
          Effect.gen(function* () {
            if (input.thread === (yield* Ref.get(armed)) && (cursor === undefined || input.cursor === cursor)) {
              yield* Ref.set(armed, undefined)
              yield* Deferred.succeed(reached, undefined)
              yield* Deferred.await(release)
            }

            return yield* next(input)
          }),
      }),
    ]),
  })

// Seen live on 2026-12-28: a restart resumed 16 turns at once, and a thread's second read came back with its last messages only.
live('a thread read again while many others are read keeps its older messages', () =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const armed = yield* Ref.make<string | undefined>(undefined)
    const reached = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    yield* session(
      { home: dirs.home, workspace: dirs.workspace, agentLoop: { defaultModel: 'scripted/default' }, turns: [], plugins: [heldRead(armed, reached, release)] },
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const started = (title: string) =>
          Effect.gen(function* () {
            const thread = yield* kernel.invoke(threadsCreate, { title })
            yield* Effect.forEach(['the first', 'the second', 'the third'], text =>
              kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: `${text} of ${title}` }] }),
            )

            return thread.id
          })
        const read = (threadId: string) => kernel.invoke(agentContext, { threadId })
        const busy = yield* started('busy')
        const others = yield* Effect.forEach(
          Array.from({ length: 8 }, (_, index) => `other ${index}`),
          started,
        )
        yield* read(busy)

        yield* Ref.set(armed, busy)
        const again = yield* Effect.forkChild(read(busy))
        yield* Deferred.await(reached)
        yield* Effect.forEach(others, read)
        yield* Deferred.succeed(release, undefined)

        const during = JSON.stringify((yield* Fiber.join(again)).messages)
        assert.include(during, 'the first of busy')
        assert.include(during, 'the third of busy')
        assert.include(JSON.stringify((yield* read(busy)).messages), 'the first of busy', 'and the short history is not remembered')
      }),
    )
  }),
)

live('the model receives the entire prompt when eight other histories displace a pending read', () =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const armed = yield* Ref.make<string | undefined>(undefined)
    const reached = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const prompts: Array<string> = []
    yield* session(
      {
        home: dirs.home,
        workspace: dirs.workspace,
        agentLoop: { defaultModel: 'scripted/default' },
        turns: [
          request => {
            prompts.push(JSON.stringify(request.messages))
            return { text: ['answered'] }
          },
        ],
        // The third row is the overlap with the cached history. Ignore unrelated reads during turn startup.
        plugins: [heldRead(armed, reached, release, 2)],
      },
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const send = (thread: string, text: string) => kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text }] })
        const others = yield* Effect.forEach(
          Array.from({ length: 8 }, (_, index) => `neighbor ${index}`),
          title => kernel.invoke(threadsCreate, { title }).pipe(Effect.tap(thread => send(thread.id, title))),
        )
        const { id } = yield* kernel.invoke(threadsCreate, { title: 'prompt under pressure' })
        const prefix = ['oldest instruction', 'middle constraint', 'overlap marker']
        yield* Effect.forEach(prefix, text => send(id, text))
        // The model reads a separate history from the caller of agent.context.
        yield* threadMessages(id).pipe(Effect.provideService(PromptRead, true))
        yield* send(id, 'current question')
        yield* Ref.set(armed, id)
        const turn = yield* Effect.forkChild(kernel.invoke(agentRun, { threadId: id, wait: true }))
        yield* Effect.raceFirst(
          Deferred.await(reached),
          Fiber.join(turn).pipe(Effect.andThen(Effect.die(new Error('The turn ended before reading the cached prompt overlap')))),
        )
        yield* Effect.forEach(others, thread => kernel.invoke(agentContext, { threadId: thread.id }))
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(turn)

        assert.lengthOf(prompts, 1)
        const prompt = prompts[0] ?? ''
        for (const text of [...prefix, 'current question']) assert.include(prompt, text)
        assert.notInclude(prompt, 'neighbor ')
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
