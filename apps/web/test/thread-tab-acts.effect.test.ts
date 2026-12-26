// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { ThreadTitleChanged } from '@notrecode/threads/contracts'
import { toasts, type ToastInput } from '@notrecode/web-plugin/toast'
import { Effect, Schema, Stream } from 'effect'
import { KernelClient } from '../src/web/kernel-client.ts'
import { runThreadAct } from '../src/web/shell/thread-tab-acts.ts'

describe("a thread tab's Generate title", () => {
  it.effect('calls threads.generateTitle once and shows the rename with Undo, or the unchanged line', () =>
    Effect.gen(function* () {
      const calls: Array<[string, Schema.Json]> = []
      const seen: Array<ToastInput> = []
      const off = toasts.subscribe(input => seen.push(input))
      const client = (reply: Schema.Json) =>
        KernelClient.of({
          participant: { id: 'local', kind: 'human' },
          invoke: () => Effect.die(new Error('this test only calls by id')),
          invokeById: (operation, input) => Effect.sync(() => (calls.push([operation, input]), reply)),
          stream: () => Stream.die(new Error('this test opens no stream')),
          generations: Stream.empty,
          status: Stream.empty,
          nextAttempt: Stream.empty,
          retryNow: Effect.void,
          protocol: Effect.succeed(2),
          backlog: Effect.succeed({ streams: 0, queued: 0 }),
        })
      yield* runThreadAct({
        client: client({ thread: 't1', title: 'Plan the launch', previousTitle: 'Hello', outcome: 'renamed', model: 'scripted/titler' }),
        threadId: 't1',
        act: { _tag: 'GenerateTitle' },
      })
      yield* runThreadAct({
        client: client({ thread: 't1', title: 'Plan the launch', previousTitle: 'Plan the launch', outcome: 'unchanged', model: 'scripted/titler' }),
        threadId: 't1',
        act: { _tag: 'GenerateTitle' },
      })
      off()
      assert.deepStrictEqual(calls, [
        ['threads.generateTitle', { thread: 't1' }],
        ['threads.generateTitle', { thread: 't1' }],
      ])
      assert.deepStrictEqual(seen, [
        {
          message: 'Renamed thread to “Plan the launch”',
          action: {
            label: 'Undo',
            command: 'thread.rename',
            input: { threadId: 't1', title: 'Hello', expectedTitle: 'Plan the launch' },
          },
        },
        { message: 'The title still fits' },
      ])
    }),
  )

  it.effect('a title Undo passes the generated title as expectedTitle, and keeps the newer title when it changed meanwhile', () =>
    Effect.gen(function* () {
      const calls: Array<[string, unknown]> = []
      const seen: Array<ToastInput> = []
      const off = toasts.subscribe(input => seen.push(input))
      const client = KernelClient.of({
        participant: { id: 'local', kind: 'human' },
        invoke: (operation, input) => {
          calls.push([operation.id, input])
          // SAFETY: the act calls threads.rename, and this client fails that call with its ThreadTitleChanged tag.
          return Effect.fail(
            new ThreadTitleChanged({
              thread: 't1',
              title: 'Newer title',
              message: 'the title changed',
              hint: 'read it again',
            }),
          ) as Effect.Effect<never>
        },
        invokeById: () => Effect.die(new Error('this test only calls invoke')),
        stream: () => Stream.die(new Error('this test opens no stream')),
        generations: Stream.empty,
        status: Stream.empty,
        nextAttempt: Stream.empty,
        retryNow: Effect.void,
        protocol: Effect.succeed(2),
        backlog: Effect.succeed({ streams: 0, queued: 0 }),
      })
      yield* runThreadAct({
        client,
        threadId: 't1',
        act: { _tag: 'Rename', title: 'Hello', expectedTitle: 'Plan the launch' },
      })
      off()
      assert.deepStrictEqual(calls, [['threads.rename', { thread: 't1', title: 'Hello', expectedTitle: 'Plan the launch' }]])
      assert.deepStrictEqual(seen, [{ message: 'Kept “Newer title”: it changed since this title was generated.' }])
    }),
  )
})
