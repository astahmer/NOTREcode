import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Exit, FileSystem, Path, Result, type Scope } from 'effect'
import { Base64 } from 'effect/encoding'
import { questionsAsk, questionsBatch, questionsList, questionsPending } from '../src/question-contracts.ts'
import { scratch, session } from './harness.ts'

/**
 * The page reads a thread through `@ui` and `@default` operations that name the thread in their input. A person who is
 * not a member of the thread's organization must get nothing back from any of them: neither the questions waiting in
 * it nor a copy of a picture its agent named. The whole runtime is booted so the members plugin decides.
 */

const person: Participant = { id: 'local', kind: 'human' }
const stranger: Participant = { id: 'bob', kind: 'human' }
const askingAgent: Participant = { id: 'agent:coder', kind: 'agent', onBehalfOf: person }

const as = (participant: Participant, scope: { readonly thread?: string } = {}) =>
  withInvocation({ participant, scope, correlationId: `test-${participant.id}` })

/** A 1×1 PNG. */
const png = Result.getOrThrow(Base64.decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='))

const pendingOf = (kernel: KernelShape) =>
  Effect.gen(function* () {
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- waits for another fiber's insert, yielding between reads
    while (true) {
      const [first] = yield* kernel.invoke(questionsList, {}).pipe(as(person))
      if (first !== undefined) return first
      yield* Effect.yieldNow
    }
  })

/** `local` owns `acme`, so membership is enforced and `bob` reads no thread of it. */
const enforced = Effect.gen(function* () {
  const kernel = yield* Kernel
  yield* kernel.invokeEncoded('orgs.create', { id: 'acme', name: 'Acme' }).pipe(as(person))
  const thread = yield* kernel.invoke(threadsCreate, { title: 'Pick a database' }).pipe(as(person))

  return { kernel, thread }
})

const booted = <A, E>(body: (workspace: string) => Effect.Effect<A, E, Kernel | Scope.Scope>) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    yield* session(
      { home: dirs.home, workspace: dirs.workspace, turns: [], agentLoop: { defaultModel: 'scripted/default' } },
      body(dirs.workspace).pipe(Effect.scoped),
    )
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('the page reads of a thread refuse a person who cannot read it', () => {
  it.live(
    'questions.pending and questions.batch answer the thread’s questions to its reader only',
    () =>
      booted(() =>
        Effect.gen(function* () {
          const { kernel, thread } = yield* enforced
          yield* kernel
            .invoke(messagesSend, {
              thread: thread.id,
              parts: [{ _tag: 'ToolCall', callId: 'call-ask', tool: questionsAsk.id, input: { questions: [{ question: 'Which database?' }] } }],
            })
            .pipe(as(askingAgent, { thread: thread.id }))
          yield* kernel
            .invoke(questionsAsk, { questions: [{ question: 'Which database?', options: [{ label: 'SQLite' }, { label: 'Postgres' }] }] })
            .pipe(as(askingAgent, { thread: thread.id }), Effect.forkScoped)
          yield* pendingOf(kernel)

          assert.lengthOf(yield* kernel.invoke(questionsPending, { threadId: thread.id }).pipe(as(person)), 1)
          assert.lengthOf(yield* kernel.invoke(questionsBatch, { threadId: thread.id, callId: 'call-ask' }).pipe(as(person)), 1)

          const pending = yield* Effect.flip(kernel.invoke(questionsPending, { threadId: thread.id }).pipe(as(stranger)))
          assert.include(pending.message, 'you may not read it')
          const batch = yield* Effect.flip(kernel.invoke(questionsBatch, { threadId: thread.id, callId: 'call-ask' }).pipe(as(stranger)))
          assert.include(batch.message, 'you may not read it')
        }),
      ),
    30_000,
  )

  it.live(
    'artifacts.copyNamed copies a picture the thread’s agent named for its reader only',
    () =>
      booted(workspace =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { kernel, thread } = yield* enforced
          const shot = path.join(workspace, 'later.png')
          // Named before it exists, so the copy made at post time misses it and only copyNamed can read it.
          const posted = yield* kernel
            .invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: `![shot](${shot})` }] })
            .pipe(as(askingAgent, { thread: thread.id }))
          yield* fs.writeFile(shot, png)

          const copy = (caller: Participant) =>
            kernel.invokeEncoded('artifacts.copyNamed', { thread: thread.id, seq: posted.seq, named: shot }).pipe(as(caller), Effect.exit)
          const strangers = yield* copy(stranger)
          assert.isTrue(Exit.isFailure(strangers), `artifacts.copyNamed copied for a stranger: ${JSON.stringify(strangers)}`)
          // messages.list runs as the caller, so the members guard refuses the read the copy starts from.
          assert.include(JSON.stringify(strangers), `message ${posted.seq} could not be read: you are not a reader of thread ${thread.id}`)
          assert.isTrue(Exit.isSuccess(yield* copy(person)), 'the thread’s reader gets the copy')
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
    30_000,
  )
})
