import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { type Message, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Path } from 'effect'
import { ExternalThreadHistory, steeredPartKind } from '../src/history.ts'

const alice: Invocation = { participant: { id: 'human:alice', kind: 'human' }, scope: {}, correlationId: 'corr-alice' }
const claude: Invocation = { participant: { id: 'agent:claude-code', kind: 'agent' }, scope: {}, correlationId: 'corr-claude' }
const codex: Invocation = { participant: { id: 'agent:codex', kind: 'agent' }, scope: {}, correlationId: 'corr-codex' }

const post = (kernel: KernelShape, thread: string, as: Invocation, text: string, extra: Message['parts'] = []) =>
  kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text }, ...extra] }).pipe(withInvocation(as))

/** A thread whose turn read the first message and then wrote `answers` messages, more than one page of the check. */
const longTurn = <A, E, R>(answers: number, use: (kernel: KernelShape, thread: string, past: Effect.Effect<boolean, unknown>) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const filename = path.join(yield* fs.makeTempDirectoryScoped(), 'past.db')
    return yield* Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = (yield* kernel.invoke(threadsCreate, { title: 'one long turn' }).pipe(withInvocation(alice))).id
      const { seq } = yield* post(kernel, thread, alice, 'do the work')
      yield* Effect.forEach(
        Array.from({ length: answers }, (_, index) => index),
        index => post(kernel, thread, claude, `step ${String(index)}`),
      )
      return yield* use(
        kernel,
        thread,
        ExternalThreadHistory.mayHaveInputPast({ threadId: thread, through: seq, agent: 'claude-code' }).pipe(
          Effect.provideService(Kernel, kernel),
          withInvocation(claude),
        ),
      )
    }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('input past the prompt a settled turn read', () => {
  it.live('is ruled out however many messages the turn wrote itself', () =>
    longTurn(40, (_kernel, _thread, past) =>
      Effect.gen(function* () {
        assert.isFalse(yield* past, 'nobody else wrote, so the thread is not read back')
      }),
    ),
  )

  it.live("is found behind the turn's own messages, from a person or another agent", () =>
    Effect.gen(function* () {
      for (const sender of [alice, codex])
        yield* longTurn(40, (kernel, thread, past) =>
          Effect.gen(function* () {
            yield* post(kernel, thread, sender, 'and this too')
            assert.isTrue(yield* past, sender.participant.id)
          }),
        )
    }),
  )

  it.live('does not count a message the running turn already read', () =>
    longTurn(2, (kernel, thread, past) =>
      Effect.gen(function* () {
        yield* post(kernel, thread, alice, 'steer', [{ _tag: 'Extension', kind: steeredPartKind, data: { runId: 'run-1' } }])
        assert.isFalse(yield* past)
      }),
    ),
  )
})
