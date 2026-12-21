import { assert, describe, it } from '@effect/vitest'
import { defineOperation } from '@notrecode/kernel/operation'
import { type ConnectionStatus, type TransportClient, Unauthenticated } from '@notrecode/transport/client'
import { Effect, Exit, Fiber, Option, Schema, Stream, SubscriptionRef } from 'effect'
import { TestClock } from 'effect/testing'
import { holdingEndedReads } from '../src/web/kernel-client.ts'

/**
 * Owner 2026-12-20, after a serve handover: the thread list, the pinned row, the Automations card, processes, the queue
 * and the composer each drew the same red "the session ended" line, beside the shell's "Disconnected · Draft kept ·
 * Reload" card. A client that ended for good fails every open watch with its terminal reason; the page shows that
 * once, in the card, so reads and watches hold what they drew and only a write the person sends says why it failed.
 */

const ended = new Unauthenticated({ reason: 'no Hello frame in time; send Hello { token } as the first frame' })
const listRead = defineOperation({ id: 'test.list', kind: 'query', input: Schema.Struct({}), output: Schema.Number })
const listWatch = defineOperation({ id: 'test.list.watch', kind: 'subscription', input: Schema.Struct({}), output: Schema.Number })
const send = defineOperation({ id: 'test.send', kind: 'mutation', input: Schema.Struct({}), output: Schema.Number })

/** A client whose calls fail with `ended` and whose status is the given ref, as `connect`'s is once it gave up. */
const failingWith = (status: SubscriptionRef.SubscriptionRef<ConnectionStatus>): TransportClient => ({
  participant: { id: 'alice', kind: 'human' },
  invoke: () => Effect.fail(ended),
  invokeById: () => Effect.fail(ended),
  stream: operation => Stream.fromEffect(Schema.decodeUnknownEffect(operation.output)(1).pipe(Effect.orDie)).pipe(Stream.concat(Stream.fail(ended))),
  generations: Stream.empty,
  status: SubscriptionRef.changes(status),
  nextAttempt: Stream.empty,
  retryNow: Effect.void,
  protocol: Effect.succeed(2),
  backlog: Effect.succeed({ streams: 0, queued: 0 }),
})

/** Still pending a second after the client ended: the read holds instead of failing. */
const holds = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Effect.timeoutOption(effect, '1 second'))
    yield* TestClock.adjust('1 second')
    const settled = yield* Fiber.join(fiber)

    return Option.isNone(settled)
  })

describe('a page whose connection ended for good', () => {
  it.effect('holds its reads and watches, and fails only the write', () =>
    Effect.gen(function* () {
      const client = holdingEndedReads(failingWith(yield* SubscriptionRef.make<ConnectionStatus>('closed')))
      assert.isTrue(yield* holds(client.invoke(listRead, {})), 'a query holds')
      assert.isTrue(yield* holds(client.invokeById(listRead.id, {}, { readOnly: true })), 'a read by id holds')
      assert.isTrue(yield* holds(Stream.runCollect(client.stream(listWatch, {}))), 'a watch keeps what it drew and holds')
      const written = yield* Effect.exit(client.invoke(send, {}))
      assert.isTrue(Exit.hasFails(written), 'a write says why it failed')
      const byId = yield* Effect.exit(client.invokeById(send.id, {}))
      assert.isTrue(Exit.hasFails(byId), 'a write by id says why it failed')
    }),
  )

  it.effect('lets the same failure through while the connection is up: that is the call’s own refusal', () =>
    Effect.gen(function* () {
      const client = holdingEndedReads(failingWith(yield* SubscriptionRef.make<ConnectionStatus>('connected')))
      assert.isTrue(Exit.hasFails(yield* Effect.exit(client.invoke(listRead, {}))))
      assert.isTrue(Exit.hasFails(yield* Effect.exit(Stream.runCollect(client.stream(listWatch, {})))))
    }),
  )
})
