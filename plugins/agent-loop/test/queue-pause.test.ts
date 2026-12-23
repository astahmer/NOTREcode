import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { runsGet } from '@notrecode/runs'
import { type Message, messagesList, messagesSend, messagesWatch, threadsCreate } from '@notrecode/threads/contracts'
import { Deferred, Effect, Option, Schedule, type Scope, Stream } from 'effect'
import { threadsShare } from '@notrecode/members/contracts'
import { makeMembersPlugin } from '@notrecode/members'
import { agentRun } from '../src/index.ts'
import { agentQueueAdd, agentQueueList, agentQueuePause, agentQueueResume, agentQueueSend } from '../src/queue-contracts.ts'
import { fixtureTools, scratch, session } from './harness.ts'

/**
 * A thread's queue can be paused: while it is, a completed turn and the boot recovery leave the queue alone, an add on an
 * idle thread stores the message without sending it, Send now still sends, and a resume sends the next message once the
 * thread is idle. The pause is per thread and persisted.
 */

const model = 'scripted/default'

const texts = (messages: ReadonlyArray<Message>) =>
  messages.flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' ? [`${message.author.kind}:${part.text}`] : [])))

const messagesOf = (threadId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => Effect.map(kernel.invoke(messagesList, { thread: threadId, limit: 500 }), page => texts(page.messages)))

/** Waits on the run journal until the run completed. */
const completed = (runId: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    yield* kernel
      .invoke(runsGet, { runId })
      .pipe(Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: run => run.state === 'completed' }), Effect.timeout('5 seconds'))
  })

/** True when no message with `text` from a person reaches the thread within a second. */
const neverPosted = (threadId: string, text: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel =>
    kernel.stream(messagesWatch, { thread: threadId }).pipe(
      Stream.filter(event => texts(event._tag === 'Delta' ? [event.message] : event.messages).includes(`human:${text}`)),
      Stream.runHead,
      Effect.timeoutOption('1 second'),
      Effect.map(Option.isNone),
    ),
  )

const live = <A, E>(name: string, test: () => Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), 10_000)

describe('pausing a thread’s queue', () => {
  live('a completed turn leaves a paused queue alone, and resume sends the next message once the thread is idle', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'default', model, tools: ['fixture.wait'] }] },
          plugins: [fixtureTools(gates)],
          turns: [{ toolCalls: [{ name: 'fixture_wait', params: {} }] }, { text: ['first done'] }, { text: ['second done'] }],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'pause after turn' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id })
          yield* Deferred.await(gates.reached)

          yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'second' })
          assert.deepStrictEqual(yield* kernel.invoke(agentQueuePause, { threadId: thread.id }), { paused: true })
          yield* Deferred.succeed(gates.release, undefined)
          yield* completed(run.runId)
          assert.isTrue(yield* neverPosted(thread.id, 'second'), 'a completed turn sends nothing while the queue is paused')
          const listed = yield* kernel.invoke(agentQueueList, { threadId: thread.id })
          assert.deepStrictEqual(
            listed.messages.map(message => message.text),
            ['second'],
          )
          assert.isTrue(listed.paused)

          const resumed = yield* kernel.invoke(agentQueueResume, { threadId: thread.id })
          assert.isNotNull(resumed.sent, 'resume sends the waiting message')
          assert.isFalse(resumed.paused)
          yield* messagesOf(thread.id).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: found => found.includes('human:second') }),
            Effect.timeout('5 seconds'),
          )
          assert.deepStrictEqual((yield* kernel.invoke(agentQueueList, { threadId: thread.id })).messages, [])
        }),
      )
    }),
  )

  live('the pause survives a restart: an add stores the message and the boot recovery sends nothing, then resume sends it', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const threadId = yield* session(
        { home: dirs.home, workspace: dirs.workspace, agentLoop: { agents: [{ id: 'default', model }] }, turns: [{ text: ['first done'] }] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'pause across boot' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id })
          yield* completed(run.runId)
          assert.deepStrictEqual(yield* kernel.invoke(agentQueuePause, { threadId: thread.id }), { paused: true })
          const added = yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'later' })
          assert.strictEqual(added.queued?.text, 'later')
          assert.isTrue(yield* neverPosted(thread.id, 'later'), 'an add on a paused idle thread stores the message without sending it')

          return thread.id
        }),
      )
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, agentLoop: { agents: [{ id: 'default', model }] }, turns: [{ text: ['later done'] }] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          assert.isTrue(yield* neverPosted(threadId, 'later'), 'the boot recovery leaves a paused queue alone')
          const listed = yield* kernel.invoke(agentQueueList, { threadId })
          assert.deepStrictEqual(
            listed.messages.map(message => message.text),
            ['later'],
          )
          assert.isTrue(listed.paused, 'the pause is still stored after the restart')

          const resumed = yield* kernel.invoke(agentQueueResume, { threadId })
          assert.isNotNull(resumed.sent, 'resume sends the stored message')
          yield* messagesOf(threadId).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: found => found.includes('human:later') }),
            Effect.timeout('5 seconds'),
          )
          assert.deepStrictEqual((yield* kernel.invoke(agentQueueList, { threadId })).messages, [])
        }),
      )
    }),
  )

  live('Send now still sends a queued message while the queue is paused', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, agentLoop: { agents: [{ id: 'default', model }] }, turns: [{ text: ['first done'] }] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'send now while paused' })
          yield* kernel.invoke(agentQueuePause, { threadId: thread.id })
          const added = yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'first' })
          assert.isTrue(yield* neverPosted(thread.id, 'first'), 'the add waits while paused')
          const sent = yield* kernel.invoke(agentQueueSend, { threadId: thread.id, id: added.queued?.id ?? '' })
          assert.isNotNull(sent.sent, 'Send now bypasses the pause')
          yield* messagesOf(thread.id).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: found => found.includes('human:first') }),
            Effect.timeout('5 seconds'),
          )
          assert.deepStrictEqual((yield* kernel.invoke(agentQueueList, { threadId: thread.id })).messages, [])
        }),
      )
    }),
  )

  live('a guest with read only is refused when it pauses the queue', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'default', model }] },
          plugins: [makeMembersPlugin({ owners: [] })],
          without: ['members'],
          turns: [],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'viewer' })
          yield* kernel.invoke(threadsShare, { thread: thread.id, with: 'guest:inv_v:*', rights: ['read'] })
          const denied = yield* Effect.exit(
            kernel
              .invoke(agentQueuePause, { threadId: thread.id })
              .pipe(withInvocation({ participant: { id: 'guest:inv_v:1', kind: 'human' }, scope: {}, correlationId: 'corr-viewer' })),
          )
          assert.include(JSON.stringify(denied), 'OperationDenied')
        }),
      )
    }),
  )
})
