import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { defineOperation } from '@notrecode/kernel/operation'
import { runsPlugin } from '@notrecode/runs'
import { NotificationKinds, notifyPublish, notifyResolve } from '@notrecode/runtime-contracts/notifications'
import { threadsPlugin } from '@notrecode/threads'
import { Effect, Schema } from 'effect'
import { makeInboxPlugin } from '../src/index.ts'
import { alice, aliceRef, database, listInbox } from './harness.ts'

const decide = defineOperation({
  id: 'fixture.decide',
  kind: 'mutation',
  input: Schema.Struct({ id: Schema.String, approved: Schema.Boolean }),
  output: Schema.Void,
})
const approve = { id: 'approve', label: 'Approve', operation: decide.id, fields: [], style: 'primary' } as const
const deny = { id: 'deny', label: 'Deny', operation: decide.id, fields: [], style: 'danger' } as const

/** A request: its kind declares decisions, and its producer rewrites the row into who answered before closing it. */
const request = NotificationKinds.define({
  id: 'fixture.request',
  title: 'Someone asks',
  version: 1,
  producer: 'fixture',
  severity: 'blocking',
  payload: Schema.String,
  actions: [
    NotificationKinds.action({ descriptor: approve, target: decide, fixed: subject => ({ id: subject.id, approved: true }) }),
    NotificationKinds.action({ descriptor: deny, target: decide, fixed: subject => ({ id: subject.id, approved: false }) }),
  ],
})
/** An asked question: blocking, nothing to press on the row, closed when answered, skipped or withdrawn. */
const question = NotificationKinds.define({
  id: 'fixture.question',
  title: 'A question',
  version: 1,
  producer: 'fixture',
  severity: 'blocking',
  payload: Schema.String,
})
/** A low disk: a failure with nothing to press, closed when the space comes back. */
const lowSpace = NotificationKinds.define({
  id: 'fixture.lowSpace',
  title: 'Low space',
  version: 1,
  producer: 'fixture',
  severity: 'failed',
  payload: Schema.String,
})

const eventOf = (kind: typeof request, patch: Partial<typeof notifyPublish.input.Type>) =>
  ({
    schemaVersion: 1,
    eventId: `${kind.id}:1`,
    producer: kind.producer,
    kind: kind.id,
    kindVersion: kind.version,
    severity: kind.severity,
    occurredAt: 1,
    audience: { _tag: 'Participant', participant: 'alice' },
    subject: { kind: 'fixture', id: kind.id },
    title: kind.title,
    body: '',
    payload: 'fixture',
    actions: [],
    groupKey: kind.id,
    dedupeKey: kind.id,
    ...patch,
  }) satisfies typeof notifyPublish.input.Type

const closed = (kind: typeof request, sourceRevision?: number) =>
  ({
    schemaVersion: 1,
    producer: kind.producer,
    kind: kind.id,
    dedupeKey: kind.id,
    resolution: 'resolved',
    resolvedAt: 5,
    ...(sourceRevision === undefined ? {} : { sourceRevision }),
  }) as const

describe('the answered view (M68)', () => {
  it.effect('lists only requests rewritten into who answered them, never a closed question or a recovered failure', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([
        threadsPlugin,
        runsPlugin(),
        makeInboxPlugin({
          notificationKinds: [
            { kind: request, owner: aliceRef },
            { kind: question, owner: aliceRef },
            { kind: lowSpace, owner: aliceRef },
          ],
        }),
      ])
      const publish = (event: typeof notifyPublish.input.Type) =>
        kernel.invoke(notifyPublish, event).pipe(
          withInvocation(alice),
          Effect.tap(receipt => Effect.sync(() => assert.strictEqual(receipt._tag, 'Accepted', event.eventId))),
        )
      const resolve = (event: typeof notifyResolve.input.Type) =>
        kernel.invoke(notifyResolve, event).pipe(
          withInvocation(alice),
          Effect.tap(receipt => Effect.sync(() => assert.strictEqual(receipt._tag, 'Accepted', event.kind))),
        )

      yield* publish(eventOf(request, { sourceRevision: 0, title: 'Cleo asks', actions: [approve, deny] }))
      yield* publish(eventOf(request, { eventId: 'answered', sourceRevision: 1, occurredAt: 2, title: 'Cleo asks · approved by sam' }))
      yield* resolve(closed(request, 1))
      yield* publish(eventOf(question, { title: 'Which style?' }))
      yield* resolve(closed(question))
      yield* publish(eventOf(lowSpace, { title: 'Free disk space is low' }))
      yield* resolve(closed(lowSpace))

      const answered = (yield* listInbox(kernel, { status: 'all', view: 'answered' })).items
      assert.deepStrictEqual(
        answered.map(item => item.title),
        ['Cleo asks · approved by sam'],
      )
    }).pipe(Effect.provide(database)),
  )
})
