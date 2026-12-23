import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { messagesSend, threadsCreate, threadsReplay } from '@notrecode/threads/contracts'
import { Effect, Layer } from 'effect'
import { runsApprove, runsPlugin, runsStart } from '@notrecode/runs'
import { approvalPlugin, platform, scratch } from '@notrecode/runs-test/fixtures'

const alice = human('alice')

describe('threads.replay approvals (runs finalize)', () => {
  it.live('a run of the thread that waited for an approval is a marker, open until the person decided', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const context = yield* Layer.build(SqlitePlatform.node({ filename: db }))
      const kernel = yield* makeKernelWithBus([runsPlugin(), approvalPlugin(), threadsPlugin]).pipe(Effect.provideContext(context))
      const thread = yield* kernel.invoke(threadsCreate, { title: 'Deploy' }).pipe(withInvocation(alice))
      yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'ship it' }] }).pipe(withInvocation(alice))
      const parked = yield* kernel.invoke(runsStart, { kind: 'fixture.approval', input: {}, threadId: thread.id, runId: 'run-a' })
      assert.strictEqual(parked.state, 'waitingApproval')

      const waiting = yield* kernel.invoke(threadsReplay, { thread: thread.id }).pipe(withInvocation(alice))
      const pending = waiting.markers.find(marker => marker.kind === 'approval')
      assert.deepInclude(pending, { label: 'soft approval', seq: 1, endAt: null, failed: false, actor: 'run:run-a' })
      assert.strictEqual(waiting.markers.at(-1)?.kind, 'approval', 'markers stay in time order')

      yield* kernel.invoke(runsApprove, { runId: 'run-a' }).pipe(withInvocation(alice))
      const decided = yield* kernel.invoke(threadsReplay, { thread: thread.id }).pipe(withInvocation(alice))
      const approval = decided.markers.find(marker => marker.kind === 'approval')
      assert.isNotNull(approval?.endAt ?? null)
      assert.strictEqual(approval?.id, pending?.id, 'one approval keeps its id once decided')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('the approval names the agent that was working in the thread when it asked, not the run', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const context = yield* Layer.build(SqlitePlatform.node({ filename: db }))
      const kernel = yield* makeKernelWithBus([runsPlugin(), approvalPlugin(), threadsPlugin]).pipe(Effect.provideContext(context))
      const thread = yield* kernel.invoke(threadsCreate, { title: 'Deploy' }).pipe(withInvocation(alice))
      yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'ship it' }] }).pipe(withInvocation(alice))
      yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'deploying' }] }).pipe(withInvocation(agent('agent:builder')))
      yield* kernel.invoke(runsStart, { kind: 'fixture.approval', input: {}, threadId: thread.id, runId: 'run-b' })

      const replay = yield* kernel.invoke(threadsReplay, { thread: thread.id }).pipe(withInvocation(alice))
      assert.deepInclude(
        replay.markers.find(marker => marker.kind === 'approval'),
        { actor: 'agent:builder', actorKind: 'agent' },
      )
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})
