import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import type { TransportClient } from '@notrecode/transport/client'
import { KernelClient } from '@notrecode/web-plugin/client'
import { queryAnswers } from '@notrecode/web-plugin/query-answers'
import { Effect, Queue, Schedule, Schema, Stream } from 'effect'
import { watchtowerOperations, watchtowerReport, watchtowerScan } from '../src/contracts.ts'
import { entries as catalogRows } from '../src/exposures.ts'
import { watchtowerPlugin } from '../src/index.ts'
import { watchtowerStatus } from '../src/ui-metadata.ts'
import { database } from './harness.ts'

/**
 * An idle page read `watchtower.diff` every 30 s for the status item (11 reads in a 5-minute recording) though only a
 * scan, a report or a model summary changes it. Each of those writes is now published on `watchtower.watch`, and the
 * status item follows it instead of a timer.
 */

/**
 * What the web page is served of this plugin: an operation declared for the `ui` or `default` audience, or a catalog
 * tool (`@tools`). Anything else the transport refuses, and the status item falls back to its 30 s poll.
 */
const served = (id: string) =>
  watchtowerOperations.some(operation => operation.id === id && operation.exposure?.some(audience => audience === 'ui' || audience === 'default') === true) ||
  catalogRows.some(row => row._tag === 'Tool' && row.operation === id)

/** The page's connection over a real kernel, as the web transport answers it. */
const pageClient = (kernel: KernelShape): TransportClient => ({
  participant: { id: 'local', kind: 'human' },
  invoke: (operation, input) => kernel.invoke(operation, input),
  invokeById: (operation, input) => kernel.invokeEncoded(operation, input),
  stream: (operation, input) =>
    served(operation.id)
      ? Stream.unwrap(
          Effect.map(Effect.orDie(Schema.encodeEffect(operation.input)(input)), encoded =>
            kernel.streamEncoded(operation.id, encoded).pipe(
              Stream.mapEffect(value => Schema.decodeUnknownEffect(operation.output)(value)),
              Stream.orDie,
            ),
          ),
        )
      : Stream.die(new Error(`${operation.id} is not exposed to the page`)),
  generations: Stream.empty,
  status: Stream.empty,
  nextAttempt: Stream.empty,
  retryNow: Effect.void,
  protocol: Effect.succeed(2),
  backlog: Effect.succeed({ streams: 0, queued: 0 }),
})

describe('watchtower.watch', () => {
  it.live('the status item reads watchtower.diff again after a scan and a report, well before a 30 s poll would', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([watchtowerPlugin({ sources: [] })])
      const answers = yield* Queue.unbounded<unknown>()
      yield* Effect.forkScoped(
        Stream.runForEach(queryAnswers(watchtowerStatus.query), answer => Queue.offer(answers, answer)).pipe(
          Effect.provideService(KernelClient, pageClient(kernel)),
        ),
      )
      yield* Queue.take(answers)
      // The page's subscription goes live some scheduler turns after its first read: a scan is recorded until it answers.
      yield* Effect.raceFirst(Queue.take(answers), kernel.invoke(watchtowerScan, {}).pipe(Effect.repeat(Schedule.spaced('250 millis')))).pipe(
        Effect.timeout('2 seconds'),
      )
      yield* kernel.invoke(watchtowerReport, {})
      const after = yield* Queue.take(answers).pipe(Effect.timeout('2 seconds'))
      assert.isNotNull(after, 'the read after the report answered')
    }).pipe(Effect.provide(database), Effect.provide(NodeServices.layer)),
  )
})
