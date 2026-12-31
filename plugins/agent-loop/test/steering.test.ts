import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import type { ModelMessage, ModelRequest } from '@notrecode/models/contracts'
import { type RunEventBody, runsDriving, runsGet, runsWatch, type RunState } from '@notrecode/runs'
import { type Message, messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Deferred, Effect, Fiber, Option, Schedule, type Scope, Stream } from 'effect'
import { type AgentEvent, agentEvents, agentInterrupt, agentRun, agentSteer, isAgentProgress } from '../src/index.ts'
import { shellOutput, shellRun } from '@notrecode/tools-core/contracts'
import { steerAnswer } from '../src/cli/threads.ts'
import { fixtureTools, modelHold, scratch, session } from './harness.ts'

const model = 'scripted/default'

const startThread = (text: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const thread = yield* kernel.invoke(threadsCreate, { title: 'steering' })
    yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }] })

    return thread.id
  })

const messagesOf = (threadId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => Effect.map(kernel.invoke(messagesList, { thread: threadId, limit: 500 }), page => page.messages))

const settledStates: ReadonlyArray<RunState> = ['completed', 'failed', 'cancelled', 'waitingApproval', 'paused']

const settled = (runId: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const event = yield* kernel.stream(runsWatch, { runId }).pipe(
      Stream.map(entry => entry.event),
      Stream.filter((event): event is Extract<RunEventBody, { _tag: 'Lifecycle' }> => event._tag === 'Lifecycle' && settledStates.includes(event.state)),
      Stream.runHead,
    )

    return Option.getOrThrow(event)
  })

/** The delivery states of steering messages, as `agent.events` reports them, until `count` arrived. */
const steerEvents = (threadId: string, count: number) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    return yield* Effect.forkChild(
      kernel.stream(agentEvents, { threadId }).pipe(
        Stream.filter(isAgentProgress),
        Stream.map(delivery => delivery.event),
        Stream.filter((event): event is Extract<AgentEvent, { _tag: 'SteerDelivery' }> => event._tag === 'SteerDelivery'),
        Stream.take(count),
        Stream.runCollect,
        Effect.map(collected => collected.map(event => `${event.mode}:${event.state}`)),
      ),
      { startImmediately: true },
    )
  })

const texts = (messages: ReadonlyArray<Message>) =>
  messages.flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' ? [`${message.author.kind}:${part.text}`] : [])))

const roles = (request: ModelRequest | undefined) => request?.messages.map(message => message.role) ?? []

const toolOutputs = (request: ModelRequest | undefined) =>
  (request?.messages ?? []).flatMap((message: ModelMessage) => (message.role === 'tool' ? message.content.map(part => JSON.stringify(part.result)) : []))

// Boots the local runtime profile on a temp home (SQLite, every built-in): seconds each under a loaded machine.
const live = <A, E>(name: string, test: () => Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), 10_000)

describe('steering', () => {
  live('`now` cuts the model call in flight, keeps its partial text and starts the next step with the message', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const reached = yield* Deferred.make<void>()
      const seen: Array<ModelRequest> = []
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { defaultModel: model },
          plugins: [modelHold({ holdOnCall: 1, reached })],
          turns: [
            { text: ['writing the long version'] },
            request => {
              seen.push(request)
              return { text: ['short version, as asked'] }
            },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('explain the build')
          const events = yield* steerEvents(threadId, 3)
          const run = yield* kernel.invoke(agentRun, { threadId })
          yield* Deferred.await(reached)
          const steer = yield* kernel.invoke(agentSteer, { runId: run.runId, text: 'keep it short', mode: 'now' })
          assert.deepInclude(steer, { runId: run.runId, delivered: 'next-step', mode: 'now' })

          assert.strictEqual((yield* settled(run.runId)).state, 'completed', 'the turn goes on: a steer is not an interrupt')
          assert.deepStrictEqual(yield* Fiber.join(events), ['now:queued', 'now:delivered', 'now:applied'])
          // Stored in seq order (the cut step posts its partial text after the steer); the prompt orders it after the step.
          assert.deepStrictEqual(texts(yield* messagesOf(threadId)), [
            'human:explain the build',
            'human:keep it short',
            'agent:writing the long version',
            'agent:short version, as asked',
          ])
          assert.deepStrictEqual(seen[0]?.messages.at(-1), { role: 'user', content: 'keep it short' })
          assert.deepStrictEqual(roles(seen[0]), ['user', 'assistant', 'user'])
        }),
      )
    }),
  )

  live('`now` cancels a tool in flight and rides the message into the next step', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      const seen: Array<ModelRequest> = []
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'default', model, tools: ['fixture.wait'] }] },
          plugins: [fixtureTools(gates)],
          turns: [
            { toolCalls: [{ name: 'fixture_wait', params: {} }] },
            request => {
              seen.push(request)
              return { text: ['stop waiting'] }
            },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('wait once')
          const run = yield* kernel.invoke(agentRun, { threadId })
          yield* Deferred.await(gates.reached)
          // `release` is never completed: only the steer can end the wait.
          yield* kernel.invoke(agentSteer, { runId: run.runId, text: 'stop waiting', mode: 'now' })
          assert.strictEqual((yield* settled(run.runId)).state, 'completed')
          assert.deepStrictEqual(roles(seen[0]), ['user', 'assistant', 'tool', 'user'], 'results first, then the message: a call never splits from its result')
          const [cancelled] = toolOutputs(seen[0])
          assert.include(cancelled ?? '', 'interrupted: the person sent a message')
          assert.deepStrictEqual(seen[0]?.messages.at(-1), { role: 'user', content: 'stop waiting' })
        }),
      )
    }),
  )

  live('`now` interrupts a long shell tool that requires the foreground and explains why', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const seen: Array<ModelRequest> = []
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'default', model, tools: ['shell.run'] }] },
          turns: [
            { toolCalls: [{ name: 'shell_run', params: { onTimeout: 'kill', command: 'echo half way; echo started > started.flag; sleep 30' } }] },
            request => {
              seen.push(request)
              return { text: ['stopped the command'] }
            },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('run a long command')
          const run = yield* kernel.invoke(agentRun, { threadId })
          yield* Effect.repeat(dirs.exists('started.flag'), { schedule: Schedule.spaced('50 millis'), until: value => value }).pipe(Effect.timeout('5 seconds'))
          // The shell is running `sleep 30`: only the cut lets the turn finish before the test's 10 s budget.
          const steer = yield* kernel.invoke(agentSteer, { runId: run.runId, text: 'stop that command', mode: 'now' })
          assert.deepInclude(steer, { runId: run.runId, delivered: 'next-step', mode: 'now' })
          assert.strictEqual((yield* settled(run.runId)).state, 'completed')
          assert.deepStrictEqual(roles(seen[0]), ['user', 'assistant', 'tool', 'user'])
          assert.deepStrictEqual(seen[0]?.messages.at(-1), { role: 'user', content: 'stop that command' })
          const [result] = toolOutputs(seen[0])
          assert.include(result ?? '', 'could not move')
          assert.include(result ?? '', 'half way', 'what the command printed until then is kept')
          assert.notInclude(result ?? '', 'failed')
        }),
      )
    }),
  )

  for (const mode of ['now', 'next-step'] as const) {
    live(mode + ": a person's message moves the running command to the background and is read in the same turn, before the step's next command", () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const seen: Array<ModelRequest> = []
        const waits = 'echo started > started.flag; until [ -e go ]; do /bin/sleep 0.05; done; echo merged > merged.flag; echo finished'
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            agentLoop: { agents: [{ id: 'default', model, tools: ['shell.run'] }] },
            turns: [
              {
                toolCalls: [
                  { name: 'shell_run', params: { command: waits } },
                  { name: 'shell_run', params: { command: 'echo deployed > deployed.flag' } },
                ],
              },
              request => {
                seen.push(request)
                return { text: ['read your message'] }
              },
              { text: ['the merge ended'] },
            ],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* startThread('merge, then deploy')
            const run = yield* kernel.invoke(agentRun, { threadId })
            yield* Effect.repeat(dirs.exists('started.flag'), { schedule: Schedule.spaced('50 millis'), until: value => value }).pipe(
              Effect.timeout('5 seconds'),
            )
            // Nothing ends the command before the turn is over, so only the message can.
            yield* kernel.invoke(agentSteer, { runId: run.runId, text: 'how is it going?', mode })
            assert.strictEqual((yield* settled(run.runId)).state, 'completed')
            assert.deepStrictEqual(seen[0]?.messages.at(-1), { role: 'user', content: 'how is it going?' })
            const [moved, next] = toolOutputs(seen[0])
            assert.include(moved ?? '', 'Backgrounded')
            assert.include(next ?? '', 'skipped', 'the deploy may need the end of the merge')
            assert.isFalse(yield* dirs.exists('deployed.flag'))

            yield* kernel.invoke(shellRun, { command: 'echo > go' })
            const output = yield* kernel.invoke(shellOutput, { jobId: 'job-1', wait: true })
            assert.deepInclude(output, { status: 'exited', stdout: 'finished\n' })
            yield* Effect.repeat(dirs.exists('merged.flag'), { schedule: Schedule.spaced('50 millis'), until: value => value }).pipe(
              Effect.timeout('5 seconds'),
            )
          }),
        )
      }),
    )
  }

  live('`now` on a turn another server drives says it is read at the next step, and cuts nothing', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      const elsewhere = definePlugin({
        id: 'fixture-elsewhere',
        version: '1.0.0',
        setup: Effect.succeed([contribute(runsDriving).around({ name: 'fixture-elsewhere', wrap: () => () => Effect.succeed({ runIds: [] }) })]),
      })
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'default', model, tools: ['fixture.wait'] }] },
          plugins: [fixtureTools(gates), elsewhere],
          turns: [{ toolCalls: [{ name: 'fixture_wait', params: {} }] }, { text: ['noted'] }],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('wait once')
          const run = yield* kernel.invoke(agentRun, { threadId })
          yield* Deferred.await(gates.reached)
          const steer = yield* kernel.invoke(agentSteer, { runId: run.runId, text: 'right now', mode: 'now' })
          assert.deepInclude(steer, { runId: run.runId, delivered: 'next-step', mode: 'next-step' })
          yield* Deferred.succeed(gates.release, undefined)
          assert.strictEqual((yield* settled(run.runId)).state, 'completed')
        }),
      )
    }),
  )

  it('the terminal says when the turn reads a steer, and which server takes a queued one', () => {
    const asked = { state: 'running', thread: 't1', now: true }
    assert.include(steerAnswer({ runId: 'r1', messageSeq: 4, mode: 'now', delivered: 'next-step' }, asked), 'now: the step in flight stops')
    assert.include(steerAnswer({ runId: 'r1', messageSeq: 4, mode: 'next-step', delivered: 'next-step' }, asked), 'not at once: another server drives the run')
    assert.notInclude(steerAnswer({ runId: 'r1', messageSeq: 4, mode: 'next-step', delivered: 'next-step' }, { ...asked, now: false }), 'not at once')
    assert.include(
      steerAnswer({ runId: 'r1', queuedId: 'q1', queuedFor: 'this-turn', delivered: 'queued' }, asked),
      'the server that drives it gives it to the turn',
    )
    assert.include(steerAnswer({ runId: 'r1', queuedId: 'q1', queuedFor: 'next-turn', delivered: 'queued' }, asked), 'queued for the next turn')
  })

  live('`next-step` lets the tool in flight finish and rides the next model call, reporting each state', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      const seen: Array<ModelRequest> = []
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'default', model, tools: ['fixture.wait'] }] },
          plugins: [fixtureTools(gates)],
          turns: [
            { toolCalls: [{ name: 'fixture_wait', params: {} }] },
            request => {
              seen.push(request)
              return { text: ['done, and noted'] }
            },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('wait once')
          const events = yield* steerEvents(threadId, 3)
          const run = yield* kernel.invoke(agentRun, { threadId })
          yield* Deferred.await(gates.reached)
          const steer = yield* kernel.invoke(agentSteer, { runId: run.runId, text: 'also note it' })
          assert.deepInclude(steer, { delivered: 'next-step', mode: 'next-step' })
          yield* Deferred.succeed(gates.release, undefined)
          assert.strictEqual((yield* settled(run.runId)).state, 'completed')
          assert.deepStrictEqual(yield* Fiber.join(events), ['next-step:queued', 'next-step:delivered', 'next-step:applied'])
          assert.deepStrictEqual(toolOutputs(seen[0]), ['{"waited":true}'], 'the tool finished instead of being cancelled')
          assert.deepStrictEqual(roles(seen[0]), ['user', 'assistant', 'tool', 'user'])
        }),
      )
    }),
  )

  live('a run and a steer repeated with the same idempotency key answer the first result and post one message', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'default', model, tools: ['fixture.wait'] }] },
          plugins: [fixtureTools(gates)],
          turns: [{ toolCalls: [{ name: 'fixture_wait', params: {} }] }, { text: ['answered'] }],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('explain the build')
          const run = yield* kernel.invoke(agentRun, { threadId, idempotencyKey: 'press-1' })
          yield* Deferred.await(gates.reached)
          const again = yield* kernel.invoke(agentRun, { threadId, idempotencyKey: 'press-1' })
          assert.strictEqual(again.runId, run.runId, 'a repeat of the same press answers the turn it already started')
          const steer = yield* kernel.invoke(agentSteer, { runId: run.runId, text: 'keep it short', idempotencyKey: 'steer-1' })
          const repeated = yield* kernel.invoke(agentSteer, { runId: run.runId, text: 'keep it short', idempotencyKey: 'steer-1' })
          assert.deepStrictEqual(repeated, steer, 'a resent steer answers the first one')
          assert.lengthOf(
            (yield* messagesOf(threadId)).filter(message => message.parts.some(part => part._tag === 'Text' && part.text === 'keep it short')),
            1,
            'the steer posted its message once',
          )
          yield* Deferred.succeed(gates.release, undefined)
          assert.strictEqual((yield* settled(run.runId)).state, 'completed')
        }),
      )
    }),
  )

  live('a steer resent with its key after an answer never arrived is found by that key and not posted again', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      // Two callers: the kernel's own dedupe answers one caller's repeat, so another caller reaches the steer with the
      // same key, as a resend does after a restart forgot the answer.
      const caller = (id: string) => withInvocation({ participant: { id, kind: 'human' }, scope: {}, correlationId: `c-${id}` })
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'default', model, tools: ['fixture.wait'] }] },
          plugins: [fixtureTools(gates)],
          turns: [{ toolCalls: [{ name: 'fixture_wait', params: {} }] }, { text: ['answered'] }],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('wait once')
          const run = yield* kernel.invoke(agentRun, { threadId })
          yield* Deferred.await(gates.reached)
          const first = yield* kernel.invoke(agentSteer, { runId: run.runId, text: 'keep it short', idempotencyKey: 'steer-7' }).pipe(caller('ann'))
          const resent = yield* kernel.invoke(agentSteer, { runId: run.runId, text: 'keep it short', idempotencyKey: 'steer-7' }).pipe(caller('bob'))
          assert.deepStrictEqual(resent, first, 'the message found by its key answers the first steer')
          const found = yield* kernel.invoke(messagesList, { thread: threadId, correlationId: 'steer-7', limit: 1 })
          assert.strictEqual(found.messages[0]?.id, first.messageId, 'the client finds the steer it sent by its key')
          assert.lengthOf(
            (yield* messagesOf(threadId)).filter(message => message.parts.some(part => part._tag === 'Text' && part.text === 'keep it short')),
            1,
            'posted once',
          )
          yield* Deferred.succeed(gates.release, undefined)
          assert.strictEqual((yield* settled(run.runId)).state, 'completed')
        }),
      )
    }),
  )

  live('a stop naming an old run leaves the turn that runs now alone', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'default', model, tools: ['fixture.wait'] }] },
          plugins: [fixtureTools(gates)],
          turns: [{ text: ['first done'] }, { toolCalls: [{ name: 'fixture_wait', params: {} }] }, { text: ['second done'] }],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('first')
          const first = yield* kernel.invoke(agentRun, { threadId })
          assert.strictEqual((yield* settled(first.runId)).state, 'completed')
          yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'second' }] })
          const next = yield* kernel.invoke(agentRun, { threadId })
          assert.notStrictEqual(next.runId, first.runId)
          yield* Deferred.await(gates.reached)
          // A Stop pressed on the first turn that reaches the server only once the next one runs.
          const stopped = yield* kernel.invoke(agentInterrupt, { runId: first.runId })
          assert.deepStrictEqual(stopped, { runId: first.runId, state: 'completed' }, 'the old run is over: the stop changes nothing')
          assert.strictEqual((yield* kernel.invoke(runsGet, { runId: next.runId })).state, 'running', 'the turn running now goes on')
          yield* Deferred.succeed(gates.release, undefined)
          assert.strictEqual((yield* settled(next.runId)).state, 'completed')
          assert.deepStrictEqual(texts(yield* messagesOf(threadId)), ['human:first', 'agent:first done', 'human:second', 'agent:second done'])
        }),
      )
    }),
  )

  live('`next-step` posts the pictures and annotations it carries with the text', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'default', model, tools: ['fixture.wait'] }] },
          plugins: [fixtureTools(gates)],
          turns: [{ toolCalls: [{ name: 'fixture_wait', params: {} }] }, { text: ['done, and seen'] }],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('wait once')
          const run = yield* kernel.invoke(agentRun, { threadId })
          yield* Deferred.await(gates.reached)
          const picture = { _tag: 'AttachmentRef' as const, uri: 'fixture://steering-test/shot.png', mediaType: 'image/png', name: 'shot.png', size: 70 }
          const steer = yield* kernel.invoke(agentSteer, { runId: run.runId, text: 'see', attachments: [picture] })
          assert.deepInclude(steer, { delivered: 'next-step', mode: 'next-step' })
          const posted = (yield* messagesOf(threadId)).find(message => message.parts.some(part => part._tag === 'Text' && part.text === 'see'))
          assert.deepStrictEqual(posted?.parts, [{ _tag: 'Text', text: 'see' }, picture], 'the text and its picture, posted together')
          yield* Deferred.succeed(gates.release, undefined)
          assert.strictEqual((yield* settled(run.runId)).state, 'completed')
        }),
      )
    }),
  )
})
