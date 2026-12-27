import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { makeInboxPlugin } from '@notrecode/inbox'
import { inboxChanges, inboxCounts, inboxList } from '@notrecode/inbox/contracts'
import { withInvocation } from '@notrecode/kernel/invocation'
import { runsPlugin } from '@notrecode/runs'
import { personOnlyPlugin } from '@notrecode/runtime-contracts/person-only'
import { uiHostPlugin } from '@notrecode/runtime-contracts/ui-host'
import { threadsPlugin } from '@notrecode/threads'
import { threadsCreate } from '@notrecode/threads/contracts'
import { threadsCounts, threadsFacts, threadsPersonWaits, threadsPlacementFacts } from '@notrecode/threads/facts'
import { Effect, Fiber, Queue, Result, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { BrowserUse } from '../src/contracts.ts'
import { chromeNotificationKinds } from '../src/notification.ts'
import { browserUsePlugin } from '../src/plugin.ts'
import { agentOf, database, exposureBase, owner, sidesOf, site, standIn } from './harness.ts'

/**
 * A question of an agent in the owner's Chrome reaches them wherever they are: its thread needs them in the list and in the
 * counts, on an open page at once, and the inbox (the bell) has a row, until it is answered, stopped or too late.
 */
/** A thread whose agent has a page open in Chrome, on a server with a thread list and an inbox, and what the owner sees of it elsewhere. */
const elsewhere = Effect.fn('elsewhere')(function* () {
  const { command, ran } = yield* standIn()
  const kernel = yield* makeKernelWithBus([
    exposureBase,
    uiHostPlugin(),
    threadsPlugin,
    runsPlugin(),
    makeInboxPlugin({ notificationKinds: [...chromeNotificationKinds], notificationOwner: owner.participant }),
    personOnlyPlugin,
    browserUsePlugin({ askFirst: true, command }),
  ])
  const { id: threadId } = yield* kernel.invoke(threadsCreate, { title: 'Order the parts' }).pipe(withInvocation(owner))
  const sides = yield* sidesOf(kernel, threadId)
  const byAgent = withInvocation(agentOf(threadId))
  const steps = yield* Queue.unbounded<boolean>()
  yield* kernel.stream(threadsPersonWaits, {}).pipe(
    Stream.runForEach(step => Queue.offer(steps, step.waits)),
    withInvocation(owner),
    Effect.forkScoped({ startImmediately: true }),
  )
  yield* sides.asked(kernel.invoke(BrowserUse.open, { threadId, url: `${site}/cart` }).pipe(byAgent), 'yes')
  assert.deepStrictEqual([yield* Queue.take(steps), yield* Queue.take(steps)], [true, false], 'the first page asked too')

  const inbox = yield* Queue.unbounded<unknown>()
  yield* kernel.stream(inboxChanges, {}).pipe(
    Stream.runForEach(change => Queue.offer(inbox, change)),
    withInvocation(owner),
    Effect.forkScoped({ startImmediately: true }),
  )

  const seen = Effect.gen(function* () {
    const { facts } = yield* kernel.invoke(threadsFacts, { threads: [threadId] })
    const placed = yield* kernel.invoke(threadsPlacementFacts, { threads: [threadId] })
    const { attention } = yield* kernel.invoke(threadsCounts, {})
    const { needsYou, badge } = yield* kernel.invoke(inboxCounts, {})
    const { items } = yield* kernel.invoke(inboxList, {})

    return {
      waits: [facts[0]?.state, placed.facts[0]?.state].map(state => state === 'waiting'),
      attention,
      needsYou,
      bell: badge,
      rows: items.filter(item => item.needsYou && item.thread === threadId).map(item => item.title),
    }
  }).pipe(withInvocation(owner))

  /** The inbox row of the question, waited for on the inbox's own signal: the last one's close may still be on its way. */
  const rowOpened: Effect.Effect<void, Effect.Error<typeof seen>> = Effect.flatMap(seen, ({ rows }) =>
    rows.length > 0
      ? Effect.void
      : Effect.andThen(
          Queue.take(inbox),
          Effect.suspend(() => rowOpened),
        ),
  )

  /** The agent wants to pay: its question is on the card and its row in the inbox, which comes a moment after the card. */
  const paying = Effect.gen(function* () {
    // The inbox takes no notice that is as old as the row's last close, and the test's clock stands still.
    yield* TestClock.adjust('1 second')
    const pressing = yield* Effect.forkChild(Effect.result(kernel.invoke(BrowserUse.click, { threadId, ref: 'e2' }).pipe(byAgent)), {
      startImmediately: true,
    })
    yield* sides.question
    yield* rowOpened
    assert.deepStrictEqual(yield* seen, asks)

    return pressing
  })

  return { ...sides, ran, seen, steps, threadId, paying }
})

const quiet = { waits: [false, false], attention: 0, needsYou: 0, bell: 0, rows: [] }
const asks = { waits: [true, true], attention: 1, needsYou: 1, bell: 1, rows: ['Press the button “Pay now” on shop.example?'] }

const test = (title: string, body: (it: Effect.Success<ReturnType<typeof elsewhere>>) => Effect.Effect<void, unknown>) =>
  it.effect(title, () => Effect.flatMap(elsewhere(), body).pipe(Effect.provide(database), Effect.scoped, Effect.provide(NodeServices.layer)))

describe('a question from the owner’s Chrome, for an owner who is elsewhere', () => {
  test('puts its thread under “Needs you”, in the count and in the inbox, until the answer; each question anew', it =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* it.seen, quiet, 'an agent at work needs nobody')
      for (const said of ['no', 'yes'] as const) {
        const paying = yield* it.paying
        assert.isTrue(yield* Queue.take(it.steps), 'an open page moves the row at once')
        yield* it.answer(said)
        assert.strictEqual(Result.isSuccess(yield* Fiber.join(paying)), said === 'yes')
        assert.isFalse(yield* Queue.take(it.steps))
        assert.deepStrictEqual(yield* it.seen, quiet, said)
      }
    }))

  test('takes all of it back when the owner stops the agent', it =>
    Effect.gen(function* () {
      const paying = yield* it.paying
      yield* it.kernel.invoke(BrowserUse.stop, { threadId: it.threadId }).pipe(withInvocation(owner))
      assert.isTrue(Result.isFailure(yield* Fiber.join(paying)))
      assert.deepStrictEqual(yield* it.seen, quiet)
    }))

  test('takes all of it back after two minutes without an answer: nothing was pressed', it =>
    Effect.gen(function* () {
      const paying = yield* it.paying
      yield* TestClock.adjust('2 minutes')
      assert.isTrue(Result.isFailure(yield* Fiber.join(paying)))
      assert.deepStrictEqual(yield* it.seen, quiet)
      assert.notInclude(
        (yield* it.ran).map(call => call.name),
        'click',
      )
    }))
})
