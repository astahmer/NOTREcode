import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent, human } from '@notrecode/kernel-test/invocation'
import type { ScriptedStep } from '@notrecode/models'
import { runsList } from '@notrecode/runs/contracts'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Deferred, Effect, Fiber, Ref, type Scope } from 'effect'
import { agentPrompt, agentRun } from '../src/index.ts'
import { scratch, session, settled } from './harness.ts'

const person = human('local', { correlationId: 'the-press' })
const key = 'press-0001'
const says = (text: string) => [{ _tag: 'Text' as const, text }]

const newThread = Effect.gen(function* () {
  const kernel = yield* Kernel

  return (yield* kernel.invoke(threadsCreate, { title: 'prompt' }).pipe(withInvocation(person))).id
})

const prompt = (threadId: string, idempotencyKey = key) =>
  Effect.flatMap(Kernel, kernel => kernel.invoke(agentPrompt, { threadId, parts: says('hello'), idempotencyKey })).pipe(withInvocation(person))

const messagesOf = (threadId: string) =>
  Effect.flatMap(Kernel, kernel => Effect.map(kernel.invoke(messagesList, { thread: threadId, limit: 50 }), page => page.messages))

/** Every text of the thread, `<kind>:<text>`, in its order. */
const textsOf = (threadId: string) =>
  Effect.map(messagesOf(threadId), messages =>
    messages.flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' ? [`${message.author.kind}:${part.text}`] : []))),
  )

const turnsOf = (threadId: string) => Effect.flatMap(Kernel, kernel => kernel.invoke(runsList, { kinds: ['agent.turn'], threadId }))

/** The start of a turn hangs while `held` says so, and `reached` tells the message is stored by then. */
const heldStart = (reached: Deferred.Deferred<void>, held: Ref.Ref<boolean>) =>
  definePlugin({
    id: 'fixture-held-start',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(agentRun).around({
        name: 'held',
        wrap: next => input => Effect.flatMap(Ref.get(held), hold => (hold ? Effect.andThen(Deferred.succeed(reached, undefined), Effect.never) : next(input))),
      }),
    ]),
  })

/** Refuses to start a turn while `refuses` says so. */
const refusedStart = (refuses: Ref.Ref<boolean>) =>
  definePlugin({
    id: 'fixture-refused-start',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(agentRun).admit({
        name: 'no-start',
        guard: () => Effect.map(Ref.get(refuses), refused => (refused ? Verdict.deny('the budget is spent') : Verdict.allow)),
      }),
    ]),
  })

const answers: ReadonlyArray<ScriptedStep> = [{ text: ['first answer'] }, { text: ['second answer'] }, { text: ['third answer'] }]

// Boots the local runtime profile (SQLite files, every built-in): seconds each on a loaded machine.
const live = <A, E>(name: string, test: () => Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), 10_000)

describe('agent.prompt', () => {
  live('stores the message and starts its turn in one call, both under the correlation of the press', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { ...dirs, turns: answers, agentLoop: { defaultModel: 'scripted/default' } },
        Effect.gen(function* () {
          const threadId = yield* newThread
          const sent = yield* prompt(threadId)
          assert.isTrue(sent.started)
          assert.strictEqual((yield* settled(sent.runId)).state, 'completed')

          const messages = yield* messagesOf(threadId)
          assert.strictEqual(messages[0]?.id, sent.messageId)
          assert.strictEqual(messages[0]?.correlationId, 'the-press')
          assert.deepStrictEqual(yield* textsOf(threadId), ['human:hello', 'agent:first answer'])
        }),
      )
    }),
  )

  live('sent again after a lost answer, it answers the same message and the turn that already ran', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { ...dirs, turns: answers, agentLoop: { defaultModel: 'scripted/default' } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* newThread
          const first = yield* prompt(threadId)
          yield* settled(first.runId)
          const again = yield* prompt(threadId)
          assert.deepStrictEqual([again.messageId, again.runId], [first.messageId, first.runId])

          // The page's two calls of before, whose answers the kernel kept under other names: nothing tells it but the thread.
          const other = yield* newThread
          const message = yield* kernel.invoke(messagesSend, { thread: other, parts: says('hello'), idempotencyKey: 'press-0002' }).pipe(withInvocation(person))
          const run = yield* kernel.invoke(agentRun, { threadId: other, wait: true }).pipe(withInvocation(person))
          const repeated = yield* prompt(other, 'press-0002')
          assert.deepStrictEqual(repeated, { messageId: message.id, runId: run.runId, started: false, state: 'completed' })
          assert.lengthOf(yield* turnsOf(other), 1)
          assert.deepStrictEqual(yield* textsOf(other), ['human:hello', 'agent:second answer'])
        }),
      )
    }),
  )

  live('a server closed between the message and the start: sent again, one message and one turn', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const reached = yield* Deferred.make<void>()
      const held = yield* Ref.make(true)
      const options = { ...dirs, turns: answers, agentLoop: { defaultModel: 'scripted/default' }, plugins: [heldStart(reached, held)] }
      const threadId = yield* session(
        options,
        Effect.gen(function* () {
          const id = yield* newThread
          yield* Effect.forkChild(prompt(id), { startImmediately: true })
          yield* Deferred.await(reached)

          return id
        }),
      )
      yield* Ref.set(held, false)
      yield* session(
        options,
        Effect.gen(function* () {
          assert.deepStrictEqual(yield* textsOf(threadId), ['human:hello'], 'the message outlived the server')
          const sent = yield* prompt(threadId)
          yield* settled(sent.runId)
          assert.lengthOf(yield* turnsOf(threadId), 1)
          assert.deepStrictEqual(yield* textsOf(threadId), ['human:hello', 'agent:first answer'])
        }),
      )
    }),
  )

  live('cancelled between the message and the start, agent.run under the same key starts the one turn', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const reached = yield* Deferred.make<void>()
      const held = yield* Ref.make(true)
      yield* session(
        { ...dirs, turns: answers, agentLoop: { defaultModel: 'scripted/default' }, plugins: [heldStart(reached, held)] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* newThread
          const sending = yield* Effect.forkChild(prompt(threadId), { startImmediately: true })
          yield* Deferred.await(reached)
          yield* Fiber.interrupt(sending)
          yield* Ref.set(held, false)
          const run = yield* kernel.invoke(agentRun, { threadId, idempotencyKey: key }).pipe(withInvocation(person))
          yield* settled(run.runId)
          assert.strictEqual((yield* prompt(threadId)).runId, run.runId)
          assert.lengthOf(yield* turnsOf(threadId), 1)
          assert.deepStrictEqual(yield* textsOf(threadId), ['human:hello', 'agent:first answer'])
        }),
      )
    }),
  )

  live('a refused start keeps the message, says who refused it and why, and the same call again starts the turn', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const refuses = yield* Ref.make(true)
      yield* session(
        { ...dirs, turns: answers, agentLoop: { defaultModel: 'scripted/default' }, plugins: [refusedStart(refuses)] },
        Effect.gen(function* () {
          const threadId = yield* newThread
          const error = yield* Effect.flip(prompt(threadId))
          if (error._tag !== 'TurnNotStarted') return assert.fail(`expected TurnNotStarted, got ${error._tag}`)
          assert.strictEqual(error.messageId, (yield* messagesOf(threadId))[0]?.id)
          assert.deepInclude(error.cause, { _tag: 'OperationDenied', reason: 'the budget is spent' })
          assert.include(error.cause.by, 'no-start')

          yield* Ref.set(refuses, false)
          const sent = yield* prompt(threadId)
          assert.strictEqual(sent.messageId, error.messageId)
          yield* settled(sent.runId)
          assert.deepStrictEqual(yield* textsOf(threadId), ['human:hello', 'agent:first answer'])
        }),
      )
    }),
  )

  live('a refused message is the error of messages.send, and starts nothing', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { ...dirs, turns: answers, agentLoop: { defaultModel: 'scripted/default' } },
        Effect.gen(function* () {
          assert.strictEqual((yield* Effect.flip(prompt('no-such-thread')))._tag, 'ThreadNotFound')
          assert.lengthOf(yield* turnsOf('no-such-thread'), 0)
        }),
      )
    }),
  )

  live('several sent at once keep the order they were pressed in', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { ...dirs, turns: answers, agentLoop: { defaultModel: 'scripted/default' } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* newThread
          const pressed = ['one', 'two', 'three']
          const sent = yield* Effect.forEach(
            pressed,
            text => kernel.invoke(agentPrompt, { threadId, parts: says(text), idempotencyKey: `press-${text}` }).pipe(withInvocation(person)),
            { concurrency: 'unbounded' },
          )
          yield* Effect.forEach(sent, turn => settled(turn.runId), { discard: true })
          assert.deepStrictEqual(
            (yield* textsOf(threadId)).filter(text => text.startsWith('human:')),
            pressed.map(text => `human:${text}`),
          )
        }),
      )
    }),
  )

  live('an agent that calls it is the sender', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { ...dirs, turns: answers, agentLoop: { defaultModel: 'scripted/default' } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* newThread
          yield* kernel.invoke(agentPrompt, { threadId, parts: says('from a helper') }).pipe(withInvocation(agent('helper')), Effect.exit)
          const [message] = yield* messagesOf(threadId)
          assert.deepInclude(message?.author, { kind: 'agent', id: 'helper' })
        }),
      )
    }),
  )
})
