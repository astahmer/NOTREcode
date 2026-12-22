import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { memoryUsageStore } from '@notrecode/usage/store'
import { usagePlugin } from '@notrecode/usage'
import { usageRecord } from '@notrecode/runtime-contracts/usage'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import type { TransportClient } from '@notrecode/transport/client'
import { KernelClient } from '@notrecode/web-plugin/client'
import { queryAnswers } from '@notrecode/web-plugin/query-answers'
import { Effect, FileSystem, Layer, Option, Path, Queue, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { budgetsPlugin, budgetsSet } from '../src/index.ts'
import { budgetStatusItem } from '../src/ui-metadata.ts'
import { alice } from './harness.ts'

/**
 * An idle page re-read `budgets.status` every 30 s for the budget status item (11 reads in a 5 min recording), because
 * the item named no watch and budgets had no push. It follows `budgets.watch` now: a counted call or a changed budget
 * moves the item at once, and nothing reads it while nothing changes.
 */

/** The page's connection over a real kernel, as the web transport answers it. */
const pageClient = (kernel: KernelShape): TransportClient => ({
  participant: { id: 'local', kind: 'human' },
  invoke: (operation, input) => kernel.invoke(operation, input),
  invokeById: (operation, input) => kernel.invokeEncoded(operation, input),
  stream: (operation, input) =>
    Stream.unwrap(
      Effect.map(Effect.orDie(Schema.encodeEffect(operation.input)(input)), encoded =>
        kernel.streamEncoded(operation.id, encoded).pipe(
          Stream.mapEffect(value => Schema.decodeUnknownEffect(operation.output)(value)),
          Stream.orDie,
        ),
      ),
    ),
  generations: Stream.empty,
  status: Stream.empty,
  nextAttempt: Stream.empty,
  retryNow: Effect.void,
  protocol: Effect.succeed(2),
  backlog: Effect.succeed({ streams: 0, queued: 0 }),
})

const decodeStatuses = Schema.decodeUnknownOption(Schema.Array(Schema.Struct({ id: Schema.String, spent: Schema.Number })))

const oneCall = { provider: 'scripted', model: 'scripted/default', inputTokens: 40, outputTokens: 10, cachedTokens: 0, costMicros: 7, measured: true }

describe('the budget status item', () => {
  it.live(
    'reads the budgets again when a call is counted and when a budget is added, with no timer',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-budgets-watch-' })
        const services = yield* Layer.build(
          Layer.mergeAll(NodeServices.layer, SqlitePlatform.node({ filename: path.join(root, 'budgets.db') }), memoryUsageStore),
        )
        const kernel = yield* makeKernel([
          usagePlugin,
          budgetsPlugin({ budgets: [{ id: 'daily', scope: 'installation', metric: 'calls', window: 'day', limit: 10 }] }),
        ]).pipe(Effect.provideContext(services))
        const seen = yield* Queue.unbounded<string>()
        yield* Effect.forkScoped(
          Stream.runForEach(queryAnswers({ ...budgetStatusItem.query, input: budgetStatusItem.query.withoutThread }), answer =>
            Option.match(decodeStatuses(answer), {
              onNone: () => Effect.void,
              onSome: statuses => Queue.offer(seen, statuses.map(status => `${status.id}:${status.spent}`).join(' ')),
            }),
          ).pipe(Effect.provideService(KernelClient, pageClient(kernel))),
        )
        const until = (expected: string) => Queue.take(seen).pipe(Effect.repeat({ until: (read: string) => read === expected }), Effect.timeout('10 seconds'))

        // The mount read: the watch is open by its answer, or its first event reads again, so every change from here is seen.
        yield* until('daily:0')
        yield* kernel.invoke(usageRecord, oneCall).pipe(withInvocation(alice))
        yield* until('daily:1')
        yield* kernel
          .invoke(budgetsSet, { budget: { id: 'weekly', scope: 'installation', metric: 'calls', window: 'week', limit: 50 } })
          .pipe(withInvocation(alice))
        yield* until('daily:1 weekly:1')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  // Live 2026-12-19 :7340, no budget set: 256 budgets.watch events in 5 min (every counted call, every accounts.list)
  // re-read the same empty budgets.status 29 times.
  it.effect('announces nothing for a counted call that moves no percent, state or held run', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-budgets-watch-' })
      const services = yield* Layer.build(
        Layer.mergeAll(NodeServices.layer, SqlitePlatform.node({ filename: path.join(root, 'budgets.db') }), memoryUsageStore),
      )
      const kernel = yield* makeKernel([
        usagePlugin,
        budgetsPlugin({ budgets: [{ id: 'daily', scope: 'installation', metric: 'calls', window: 'day', limit: 1000 }] }),
      ]).pipe(Effect.provideContext(services))
      const announced = yield* Queue.unbounded<number>()
      yield* Effect.forkScoped(
        Stream.runForEach(kernel.streamEncoded('budgets.watch', {}), event =>
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ at: Schema.Number }))(event), change => Queue.offer(announced, change.at)),
        ),
      )

      assert.strictEqual(yield* Queue.take(announced), 0, 'the subscription is answered')
      for (let call = 0; call < 3; call++) yield* kernel.invoke(usageRecord, oneCall).pipe(withInvocation(alice))
      yield* TestClock.adjust('1 second')
      yield* kernel
        .invoke(budgetsSet, { budget: { id: 'weekly', scope: 'installation', metric: 'calls', window: 'week', limit: 1000 } })
        .pipe(withInvocation(alice))

      assert.strictEqual(yield* Queue.take(announced), 1000, '0% before and after each call: the next announcement is the budget set')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
