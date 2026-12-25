// @vitest-environment happy-dom
import { Component } from '@effect/ui'
import { BrowserHost } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { PageTime } from '@notrecode/kernel-test/page-time'
import type { ConnectionStatus } from '@notrecode/transport/client'
import { IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Layer, Queue, Schema, Stream, SubscriptionRef } from 'effect'
import { plansGet, plansList } from '../src/contracts.ts'
import { Plans } from '../src/ui/plans.ts'

/**
 * An open plan mounted in a page, while its run keeps moving. Each event of the run used to restart the read in flight,
 * so a plan that takes longer to read than the pause between two events never moved on screen.
 */

const takes = '300 millis'
const counted: string = plansGet.id

const plan = { id: 'p1', threadId: 't1', title: 'Ship it', runId: 'r1', owner: 'alice', createdBy: 'alice', createdAt: 0, updatedAt: 0 }

/** One plan of one step: the step's key carries how many events the run had when the plan was read. */
const answerTo = (id: string, changes: number) =>
  id === plansList.id
    ? [{ ...plan, state: 'running', currentStep: null, steps: 1 }]
    : id === plansGet.id
      ? {
          phase: 'running',
          steps: [],
          plan: {
            plan,
            run: {
              runId: 'r1',
              kind: 'plan.run',
              threadId: 't1',
              state: 'running',
              reason: null,
              pendingApproval: null,
              pendingWait: null,
              createdAt: 0,
              updatedAt: 0,
              input: {},
              output: null,
              pin: { identity: 'i', plugins: [] },
              activities: [],
              redrives: 0,
            },
            definition: { title: 'Ship it', steps: [{ key: 'port', do: 'Port the exporter', condition: { _tag: 'Checks' } }] },
            steps: [
              {
                key: `step-${changes}`,
                title: null,
                condition: { _tag: 'Checks' },
                state: 'running',
                rounds: 0,
                receiptId: null,
                rollback: null,
                decidedBy: null,
                roundTokens: null,
              },
            ],
          },
        }
      : {}

const server = () =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<object>()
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
        return Queue.offer(events, {
          planId: 'p1',
          runId: 'r1',
          event: {
            cursor: seen.changes,
            runId: 'r1',
            at: 0,
            event: { _tag: 'Activity', name: 'round', idempotencyKey: `round-${seen.changes}`, status: 'committed', error: null },
          },
        })
      }),
    }
  })

/** How many events the open plan on screen knows of, or -1 while it draws no step. */
const drawn = (page: { readonly element: HTMLElement }) =>
  Number(page.element.querySelector('[data-plan-step]')?.getAttribute('data-plan-step')?.slice('step-'.length) ?? -1)

const mounted = Effect.gen(function* () {
  const page = yield* server()
  yield* BrowserHost.mountEffect(Plans.pipe(Component.provide(Layer.succeed(IslandParams, IslandParams.of({})))), {}, page.element, { head: false }).pipe(
    Effect.provideService(KernelClient, page.client),
    PageTime.mounted,
  )
  yield* PageTime.pass(1_000)
  page.element.querySelector<HTMLElement>('[data-plan-open]')?.click()
  yield* PageTime.pass(1_000)

  return page
})

describe('an open plan in a page', () => {
  it.effect('shows newer steps while changes never stop, and the last one after them', () =>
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
