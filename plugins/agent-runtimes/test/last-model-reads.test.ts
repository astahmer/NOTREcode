import { assert } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { messagesList, messagesSend, modelChangePartKind, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Ref } from 'effect'
import { ExternalThreadHistory } from '../src/history.ts'
import { firstBootInSetup, live, scratch, session } from './harness.ts'

firstBootInSetup()

/**
 * Seen live 2026-12-24: every CLI turn read its thread from the end until it met a model change. Most threads record one,
 * in their first answer, so a turn read all of them: 8 to 12 pages of about 1 MB, 2 to 60 s on a busy server.
 */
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

live(
  "the thread's model is found without reading the messages after its last change",
  () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const rows = yield* Ref.make(0)
      yield* session(
        { ...dirs, mode: 'protocols', providers: [], plugins: [rowCounter(rows)] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'one model, long history' })
          assert.isNull(yield* ExternalThreadHistory.lastModel(thread.id), 'a thread with no answer names no model')

          const to = { model: 'claude-opus-5-5', provider: 'claude-code', effort: null }
          const data = { from: null, to, reason: 'initial', by: null, detail: null, runId: null }
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Extension', kind: modelChangePartKind, data }] })
          yield* Effect.forEach(
            Array.from({ length: 40 }, (_, index) => `message ${index}`),
            text => kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }] }),
          )
          yield* Ref.set(rows, 0)
          assert.deepStrictEqual(yield* ExternalThreadHistory.lastModel(thread.id), to)
          assert.strictEqual(yield* Ref.get(rows), 1, 'only the message that carries the change is read')
        }),
      )
    }),
  20_000, // forty messages are posted one by one in a real store
)
