import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Option, Schema } from 'effect'
import { NotificationKindData } from '../src/notification-kind-data.ts'
import { type NotificationAction, NotificationEvent, NotificationKinds, NotificationSeverity, notifyPublish, PublishReceipt } from '../src/notifications.ts'

/**
 * Compile-time proof that the neutral contract rejects a wrong shape. Each `@ts-expect-error` must be an error; if the
 * contract ever accepted one, `node --run typecheck` fails with "Unused '@ts-expect-error' directive" right here.
 */

const ApprovalPayload = Schema.Struct({ runId: Schema.String })

const kind = NotificationKinds.define({
  id: 'runs.approval',
  title: 'A test notification',
  version: 1,
  producer: 'runs',
  payload: ApprovalPayload,
  severity: 'blocking',
})

const Ping = defineOperation({ id: 'ping', kind: 'query', input: Schema.Struct({ n: Schema.Int }), output: Schema.Int })
const pingPlugin = definePlugin({
  id: 'ping',
  version: '1',
  operations: [Ping],
  setup: Effect.succeed([contribute(Ping).impl({ name: 'echo', run: input => Effect.succeed(input.n) })]),
})

const base = {
  kind,
  audience: { _tag: 'Caller' as const },
  eventId: 'e1',
  subject: { kind: 'run', id: 'r1' },
  title: 'Approve?',
  occurredAt: 1,
}

describe('notification contract: type fixtures', () => {
  it('a kind payload that does not match its declared Schema fails compilation', () => {
    // @ts-expect-error -- a wrong kind payload is a compile error, not a runtime surprise
    void (() => NotificationKinds.publish({ ...base, payload: { runId: 1 } }))
    // @ts-expect-error -- a missing field of the declared payload is a compile error
    void (() => NotificationKinds.publish({ ...base, payload: {} }))
    assert.ok(true)
  })

  it('an event cannot carry participant state: the contract is a producer intent, not an inbox row', () => {
    const event = NotificationEvent.make({
      schemaVersion: 1,
      eventId: 'e1',
      producer: 'runs',
      kind: 'runs.approval',
      kindVersion: 1,
      occurredAt: 1,
      severity: 'blocking',
      audience: { _tag: 'Caller' },
      subject: { kind: 'run', id: 'r1' },
      title: 'Approve?',
      body: '',
      payload: { runId: 'r1' },
      actions: [],
      groupKey: 'r1',
    })
    // @ts-expect-error -- read state belongs to a recipient, never to the producer's event
    void event.readAt
    // @ts-expect-error -- an event cannot be built with an archived flag
    void (() => NotificationEvent.make({ ...event, archived: true }))
    assert.notProperty(event, 'readAt')
  })

  it('actions name an operation id, never a runnable function or a capability', () => {
    const action: NotificationAction = { id: 'approve', label: 'Approve', operation: Ping.id, fields: [], style: 'primary' }
    const actionWithOperation = (operation: NotificationAction['operation']): NotificationAction => ({ ...action, operation })
    // @ts-expect-error -- an action cannot smuggle a function through its operation field
    void (() => actionWithOperation(() => 1))
    assert.strictEqual(typeof action.operation, 'string')
  })

  it('a kind declaration cannot be built without its payload codec', () => {
    // @ts-expect-error -- a kind without a payload Schema would accept any JSON
    void (() => defineNotificationKind<{ runId: string }>({ id: 'x', version: 1, producer: 'p', severity: 'info' }))
    // @ts-expect-error -- an unknown severity is not a declared notification severity
    void (() => NotificationKinds.define({ id: 'y', version: 1, producer: 'p', payload: Schema.String, severity: 'loud' }))
    assert.ok(true)
  })

  it.live('a receiver registered through the same operation object accepts the typed event', () =>
    Effect.gen(function* () {
      const receiver = definePlugin({
        id: 'receiver',
        version: '1',
        operations: [notifyPublish],
        setup: Effect.succeed([contribute(notifyPublish).impl({ name: 'accept', run: () => Effect.succeed(PublishReceipt.make({ _tag: 'Accepted' })) })]),
      })
      const kernel = yield* makeKernel([pingPlugin, receiver])
      const receipt = yield* NotificationKinds.publish({ ...base, payload: { runId: 'r1' } }).pipe(Effect.provideService(Kernel, kernel))
      assert.deepStrictEqual(receipt, { _tag: 'Accepted' })
    }).pipe(Effect.scoped),
  )
})

describe('a kind written as data', () => {
  it('takes every severity an event has, and no other', () => {
    assert.deepStrictEqual(NotificationKindData.fields.severity.literals, NotificationSeverity.literals)
  })

  it('names its icon from the closed list, with a word for it', () => {
    const decode = Schema.decodeUnknownOption(NotificationKindData)
    const data = { id: 'fixture.tide', title: 'High tide', severity: 'info' }
    const kept = decode({ ...data, look: { icon: 'clock', label: 'Tide' } })
    assert.deepStrictEqual(Option.isSome(kept) ? kept.value.look : undefined, { icon: 'clock', label: 'Tide' })
    assert.isTrue(Option.isNone(decode({ ...data, look: { icon: 'squid', label: 'Tide' } })))
    assert.isTrue(Option.isNone(decode({ ...data, look: { icon: 'clock', label: '' } })))
  })
})
