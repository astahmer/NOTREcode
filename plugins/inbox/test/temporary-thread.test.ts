import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { withInvocation } from '@notrecode/kernel/invocation'
import { runsPlugin } from '@notrecode/runs'
import { messagesSend, threadsCreateTemporary } from '@notrecode/threads/contracts'
import { threadsPlugin } from '@notrecode/threads'
import { Effect } from 'effect'
import { inboxList, notificationsSend, notificationsTerminal } from '../src/contracts.ts'
import { makeInboxPlugin } from '../src/index.ts'
import { alice, aliceRef, claude, database } from './harness.ts'

describe('temporary threads in the inbox', () => {
  it.effect('a notice or a mention about a temporary thread records nothing', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin, runsPlugin(), makeInboxPlugin({})])
      const temp = yield* kernel.invoke(threadsCreateTemporary, { title: 'Temporary title' }).pipe(withInvocation(alice))
      const terminal = yield* kernel
        .invoke(notificationsTerminal, {
          source: { kind: 'agent', id: 'fake-cli' },
          thread: temp.id,
          participant: aliceRef,
          notifications: [{ title: 'Temporary notice', body: 'must stay out of the inbox' }],
        })
        .pipe(withInvocation(alice))
      assert.deepStrictEqual(terminal.items, [])
      const notified = yield* kernel
        .invoke(notificationsSend, {
          participant: aliceRef,
          thread: temp.id,
          title: 'Temporary notice',
          body: 'must stay out of the inbox',
        })
        .pipe(withInvocation(alice))
      assert.strictEqual(notified.thread, temp.id)
      yield* kernel.invoke(messagesSend, { thread: temp.id, parts: [{ _tag: 'Text', text: '@alice temporary mention' }] }).pipe(withInvocation(claude))
      const listed = yield* kernel.invoke(inboxList, { status: 'all' }).pipe(withInvocation(alice))
      assert.deepStrictEqual(listed.items, [])
    }).pipe(Effect.provide(database)),
  )
})
