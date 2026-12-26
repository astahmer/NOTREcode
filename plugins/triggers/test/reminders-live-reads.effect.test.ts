// @vitest-environment happy-dom
import { Component } from '@effect/ui'
import { BrowserHost } from '@effect/ui/html'
import { assert, beforeEach, describe, it } from '@effect/vitest'
import { PageTime } from '@notrecode/kernel-test/page-time'
import type { ConnectionStatus } from '@notrecode/transport/client'
import { IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { StripFold } from '@notrecode/web-plugin/strip-fold'
import { Effect, Layer, Queue, Schema, Stream, SubscriptionRef } from 'effect'
import { triggersList } from '../src/contracts.ts'
import { ThreadReminders } from '../src/ui/thread-reminders.ts'

/**
 * A thread's automations mounted in a page, while they keep being armed. Each change used to restart the read in
 * flight, so a list that takes longer than the pause between two changes never came.
 */

const takes = '300 millis'
const counted: string = triggersList.id

/** One armed trigger: its title carries how many changes the server had when it was read. */
const answerTo = (id: string, changes: number) =>
  id === triggersList.id
    ? [
        {
          id: 'w1',
          name: 'wake',
          source: { type: 'timer', config: {} },
          where: [],
          action: { _tag: 'Invoke', operation: 'x.y', input: {} },
          dedupKey: null,
          rateLimit: { max: 10, perSeconds: 3600 },
          onMissed: 'latest',
          once: true,
          enabled: true,
          origin: 'api',
          file: null,
          createdBy: 'alice',
          createdAt: 0,
          updatedAt: 0,
          summary: 'after 30 minutes',
          fires: 0,
          lastFiredAt: null,
          title: `armed ${changes}`,
          nextAt: null,
          nextText: null,
          problem: null,
        },
      ]
    : {}

const server = () =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<object>()
    // As the server's watch: where things stand, as soon as it opens.
    yield* Queue.offer(events, { count: 0 })
    const status = yield* SubscriptionRef.make<ConnectionStatus>('connected')
    const seen = { changes: 0, asked: 0, answered: 0 }
    const client = KernelClient.of({
      participant: { id: 'alice', kind: 'human' },
      invoke: operation =>
        Effect.gen(function* () {
          const answer = answerTo(operation.id, seen.changes)
          if (operation.id === counted) {
            seen.asked += 1
            yield* Effect.delay(
              Effect.sync(() => {
                seen.answered += 1
              }),
              takes,
            )
          }

          return yield* Schema.decodeUnknownEffect(operation.output)(answer).pipe(Effect.orDie)
        }),
      invokeById: () => Effect.succeed({}),
      stream: operation => Stream.fromQueue(events).pipe(Stream.mapEffect(event => Schema.decodeUnknownEffect(operation.output)(event).pipe(Effect.orDie))),
      generations: Stream.empty,
      status: SubscriptionRef.changes(status),
      nextAttempt: Stream.empty,
      retryNow: Effect.void,
      protocol: Effect.succeed(2),
      backlog: Effect.succeed({ streams: 0, queued: 0 }),
    })
    const element = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement('div'))),
      created => Effect.sync(() => created.remove()),
    )

    return {
      seen,
      status,
      client,
      element,
      change: Effect.suspend(() => {
        seen.changes += 1
        return Queue.offer(events, { count: seen.changes })
      }),
    }
  })

/** How many changes the list on screen knows of, or -1 while it draws none. */
const drawn = (page: { readonly element: HTMLElement }) =>
  Number(page.element.querySelector('[data-part="reminders-next"]')?.textContent?.slice('armed '.length) ?? -1)

const mounted = Effect.gen(function* () {
  const page = yield* server()
  yield* BrowserHost.mountEffect(
    ThreadReminders.pipe(Component.provide(Layer.succeed(IslandParams, IslandParams.of({ threadId: 't1', panel: 'p1' })))),
    {},
    page.element,
    { head: false },
  ).pipe(Effect.provideService(KernelClient, page.client), PageTime.mounted)
  yield* PageTime.pass(1_000)

  return page
})

// The page keeps a strip's fold: each test starts folded.
beforeEach(() => {
  StripFold.forgetPage()
  globalThis.localStorage?.clear()
})

describe('the automations of a thread in a page', () => {
  it.effect('are read once as the page opens, not again for the first word of the watch', () =>
    Effect.gen(function* () {
      const page = yield* mounted
      yield* PageTime.pass(5_000)
      assert.strictEqual(page.seen.asked, 1)
    }).pipe(Effect.scoped),
  )

  it.effect('shows newer automations while changes never stop, and the last one after them', () =>
    Effect.gen(function* () {
      const page = yield* mounted
      yield* Effect.repeat(Effect.andThen(page.change, PageTime.pass(200)), { times: 49 })
      const during = `${drawn(page)} after ${page.seen.changes} changes in 10 s; ${page.seen.asked} reads asked, ${page.seen.answered} answered`
      assert.isAtLeast(drawn(page), 45, during)
      assert.isAtMost(page.seen.asked, 24, during)
      assert.isAtLeast(page.seen.answered, page.seen.asked - 1, during)
      yield* PageTime.pass(2300)
      assert.strictEqual(drawn(page), 50, during)
    }).pipe(Effect.scoped),
  )

  it.effect('reads once the connection is back, for what changed during the cut', () =>
    Effect.gen(function* () {
      const page = yield* mounted
      const before = page.seen.asked
      page.seen.changes = 7
      yield* SubscriptionRef.set(page.status, 'reconnecting')
      yield* PageTime.pass(1_000)
      yield* SubscriptionRef.set(page.status, 'connected')
      yield* PageTime.pass(1_000)
      assert.deepStrictEqual([page.seen.asked - before, drawn(page)], [1, 7])
    }).pipe(Effect.scoped),
  )
})
