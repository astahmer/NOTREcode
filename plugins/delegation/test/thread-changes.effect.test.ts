import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { runsWatch } from '@notrecode/runs/contracts'
import { messagesWatch } from '@notrecode/threads/contracts'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Deferred, Effect, Ref, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { threadChanges } from '../src/ui/thread-changes.ts'

/**
 * Owner 2026-12-17: the subagent rows read `delegation.turnChildren` every 3 s and `delegation.threadSubagents` every 2 s
 * while a subagent ran. They now read when the thread changes: one of its messages, or a run of it changing state.
 */
const alice = human('alice')

const clientOf = (kernel: KernelShape) =>
  KernelClient.of({
    participant: alice.participant,
    invoke: (operation, input) => kernel.invoke(operation, input).pipe(Effect.provideService(CurrentInvocation, alice)),
    invokeById: (operation, input) => kernel.invokeEncoded(operation, input).pipe(Effect.provideService(CurrentInvocation, alice)),
    stream: (operation, input) => kernel.stream(operation, input).pipe(Stream.provideService(CurrentInvocation, alice)),
    generations: Stream.empty,
    status: Stream.empty,
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  })

describe('a thread’s subagent changes', () => {
  it.effect('carry each run of the thread changing state, not its progress, and ask the watch for that thread', () =>
    Effect.gen(function* () {
      const asked: Array<string | undefined> = []
      const fixture = definePlugin({
        id: 'thread-changes-fixture',
        version: '1.0.0',
        operations: [runsWatch, messagesWatch],
        setup: Effect.succeed([
          contribute(runsWatch).impl({
            name: 'impl',
            run: input => {
              asked.push(input.threadId)
              return Stream.make(
                { cursor: 1, runId: 'child', at: 1_000, event: { _tag: 'Progress' as const, key: 'call-1', label: 'Bash', phase: 'started' as const } },
                {
                  cursor: 2,
                  runId: 'child',
                  at: 2_000,
                  event: { _tag: 'Lifecycle' as const, state: 'completed' as const, reason: null, pendingApproval: null },
                },
              )
            },
          }),
          contribute(messagesWatch).impl({ name: 'impl', run: () => Stream.empty }),
        ]),
      })
      const kernel = yield* makeKernel([fixture])
      const client = clientOf(kernel)
      const changes = yield* threadChanges('t1').pipe(Stream.runCollect, Effect.provideService(KernelClient, client))
      assert.strictEqual(changes.length, 1)
      assert.deepStrictEqual(asked, ['t1'])
    }),
  )

  // 2026-12-18: coordinator ae2be877 changed several times a second and each change re-read its 87 subagents.
  it.effect('ask for one read per window while the thread keeps changing', () =>
    Effect.gen(function* () {
      const sent = yield* Deferred.make<void>()
      const fixture = definePlugin({
        id: 'thread-changes-burst',
        version: '1.0.0',
        operations: [runsWatch, messagesWatch],
        setup: Effect.succeed([
          contribute(runsWatch).impl({ name: 'impl', run: () => Stream.empty }),
          contribute(messagesWatch).impl({
            name: 'impl',
            run: () =>
              Stream.fromIterable(Array.from({ length: 10 }, (_, cursor) => ({ _tag: 'Snapshot' as const, thread: 't1', messages: [], cursor }))).pipe(
                Stream.concat(Stream.fromEffect(Deferred.succeed(sent, undefined)).pipe(Stream.drain)),
                Stream.concat(Stream.never),
              ),
          }),
        ]),
      })
      const kernel = yield* makeKernel([fixture])
      const reads = yield* Ref.make(0)
      yield* threadChanges('t1').pipe(
        Stream.runForEach(() => Ref.update(reads, count => count + 1)),
        Effect.provideService(KernelClient, clientOf(kernel)),
        Effect.forkChild,
      )
      // The changes cross several fibers before they reach the window: let them all arrive, then move time.
      yield* Deferred.await(sent)
      yield* Effect.repeat(Effect.yieldNow, { times: 50 })
      yield* Effect.repeat(TestClock.adjust('500 millis'), { times: 20 })
      assert.strictEqual(yield* Ref.get(reads), 1, 'ten changes in one window ask for one read')
    }),
  )
})
