import { assert, describe, it } from '@effect/vitest'
import { dropOpen, dropSend } from '@notrecode/drop'
import type { Invocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { activityPlugin } from '@notrecode/activity'
import { activityList } from '@notrecode/activity/contracts'
import { makeDropStore } from '../src/store.ts'
import { bob, createThread, dropKernel, dropServices, root, setupMembers, shareThread } from './harness.ts'

const send = (kernel: KernelShape, who: Invocation, input: typeof dropSend.input.Type) => kernel.invoke(dropSend, input).pipe(withInvocation(who))
const open = (kernel: KernelShape, who: Invocation, id: string) => kernel.invoke(dropOpen, { id }).pipe(withInvocation(who))

const threadFor = (kernel: KernelShape) =>
  Effect.gen(function* () {
    yield* setupMembers(kernel)
    const thread = yield* createThread(kernel)
    yield* shareThread(kernel, root, thread.id, 'bob', ['read'])

    return thread.id
  })

/** One event per participant: enough to prove the trim keeps the newest rows of one actor and leaves the others alone. */
const eventOf = (index: number, actor: string) => ({
  drop: 'drp_0123456789abcdef',
  at: index,
  event: 'opened' as const,
  actor,
  targetKind: 'participant' as const,
})

describe('drop activity', () => {
  it.effect('the timeline shows a drop being sent and opened, with no text, note or filename in the entry', () =>
    Effect.gen(function* () {
      const kernel = yield* dropKernel({ extra: [activityPlugin({ kinds: ['drop'] })] })
      yield* TestClock.setTime(10_000)
      const thread = yield* threadFor(kernel)
      const text = 'meet at the pier at 9'
      const note = 'from the build'
      const sent = yield* send(kernel, root, { target: { kind: 'participant', thread, participant: 'bob' }, payload: { kind: 'text', text }, note })
      yield* open(kernel, bob, sent.drop.id)

      yield* TestClock.setTime(20_000)
      const listed = yield* kernel.invoke(activityList, { kinds: ['drop'] }).pipe(withInvocation(root))
      // A local participant target records the send and its delivery on the spot, then the open.
      assert.deepStrictEqual(listed.kinds, [{ kind: 'drop', state: 'ok', count: 3, message: null }])
      assert.lengthOf(listed.entries, 3)
      assert.isTrue(listed.entries.every(entry => entry.kind === 'drop'))
      assert.strictEqual(new Set(listed.entries.map(entry => entry.id)).size, 3, 'one entry per transition')
      const titles = listed.entries.map(entry => entry.title)
      for (const transition of ['sent', 'delivered', 'opened'])
        assert.isTrue(
          titles.some(title => title.includes(transition)),
          `the ${transition} is in the timeline: ${titles.join(', ')}`,
        )
      // Metadata only: the payload, the note and the drop id's payload columns never reach an activity row.
      const printed = JSON.stringify(listed)
      assert.notInclude(printed, text)
      assert.notInclude(printed, note)
      assert.notInclude(printed, 'pier')
    }).pipe(Effect.provide(dropServices())),
  )

  it.effect('drop_events keeps the newest 1000 rows per participant, trimmed as each event is appended', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const store = yield* makeDropStore(sql)
      yield* Effect.forEach(
        Array.from({ length: 1005 }, (_, index) => index),
        index => store.appendEvent(eventOf(index, 'alice')),
        {
          concurrency: 1,
          discard: true,
        },
      )
      yield* Effect.forEach([9_000, 9_001, 9_002], at => store.appendEvent({ ...eventOf(at, 'bob'), at }), { concurrency: 1, discard: true })

      const rows = yield* store.events({ limit: 2_000 })
      const alice = rows.filter(row => row.actor === 'alice')
      const keptBob = rows.filter(row => row.actor === 'bob')
      assert.lengthOf(alice, 1000, 'one participant keeps a bounded history')
      assert.lengthOf(keptBob, 3, 'another participant keeps its own history')
      // Newest kept: the 1005 appends are the rows 0..1004, so the five oldest are the ones that went.
      assert.strictEqual(Math.min(...alice.map(row => row.at)), 5)
      assert.strictEqual(Math.max(...alice.map(row => row.at)), 1004)
    }).pipe(Effect.provide(dropServices())),
  )
})
