import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { NotificationInstallation, NotificationKinds, type ProducedNotificationKind } from '@notrecode/runtime-contracts/notifications'
import { Effect, Schema } from 'effect'
import { notificationsPreferences, notificationsSendTest, notificationsSetQuietHours } from '../src/contracts.ts'
import { notificationRoutingBuiltin } from '../src/builtin.ts'

/**
 * Focus for every producer (M62): the kinds Notification rules lists are the ones the installation's producers declared,
 * whatever plugin declared them, and a blocking one still breaks through quiet hours the way the router's own does.
 */

const database = temporaryDatabase('declared-kinds.db')

const exposureBase = definePlugin({
  id: 'exposure-base',
  version: '1.0.0',
  operations: [toolsExposed],
  setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

const sendStub = defineOperation({
  id: 'notifications.send',
  kind: 'mutation',
  input: Schema.Struct({ participant: Schema.Unknown, title: Schema.String, body: Schema.String, source: Schema.Unknown, route: Schema.Unknown }),
  output: Schema.Struct({}),
})

/** Two kinds a plugin declares on its own entry, the way the disk watcher and a relayed device login now do. */
const lowSpace = NotificationKinds.define({
  id: 'disk.lowSpace',
  title: 'Free disk space is low',
  version: 1,
  payload: Schema.Struct({}),
  severity: 'failed',
  producer: 'disk',
})
const deviceLogin = NotificationKinds.define({
  id: 'accounts.device-login-waiting',
  title: 'An account sign-in waits for you',
  version: 1,
  payload: Schema.Struct({}),
  severity: 'blocking',
  producer: 'ai-accounts',
})
const owner = (id: string) => ({ id, kind: 'service' as const, installation: null })

/** Two entries of one package may declare the same kind: it is still one row. */
const declared: ReadonlyArray<ProducedNotificationKind> = [
  { kind: lowSpace, owner: owner('disk') },
  { kind: deviceLogin, owner: owner('ai-accounts') },
  { kind: deviceLogin, owner: owner('ai-accounts') },
]

const alice = human('alice')

const boot = Effect.gen(function* () {
  const sent: Array<typeof sendStub.input.Type> = []
  const stub = definePlugin({
    id: 'send-stub',
    version: '1.0.0',
    operations: [sendStub],
    setup: Effect.succeed([contribute(sendStub).impl({ name: 'stub', strength: 'default', run: input => Effect.sync(() => (sent.push(input), {})) })]),
  })
  const routing = yield* Effect.promise(() => notificationRoutingBuiltin.load({}))
  const kernel = yield* makeKernel([exposureBase, ...routing, stub]).pipe(
    Effect.provideService(NotificationInstallation, {
      kinds: Effect.succeed(declared),
      channels: Effect.succeed(['desktop', 'in-app']),
      mentionObservers: Effect.succeed([]),
    }),
  )

  return { kernel, sent }
})

describe('the kinds Notification rules lists (M62)', () => {
  it.effect('lists every kind a producer declared, once, with its own severity', () =>
    Effect.gen(function* () {
      const { kernel } = yield* boot
      const view = yield* kernel.invoke(notificationsPreferences, {}).pipe(withInvocation(alice))
      assert.deepStrictEqual(view.kinds, [
        { id: 'disk.lowSpace', title: 'Free disk space is low', severity: 'failed' },
        { id: 'accounts.device-login-waiting', title: 'An account sign-in waits for you', severity: 'blocking' },
      ])
      assert.deepStrictEqual([...new Set(view.effective.map(cell => cell.kind))], ['*', 'disk.lowSpace', 'accounts.device-login-waiting'])
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('in quiet hours, a declared blocking kind still reaches the desktop and a declared failed one waits', () =>
    Effect.gen(function* () {
      const { kernel, sent } = yield* boot
      // The test clock reads Thursday 1970-01-01 00:00 UTC: inside this window, with breakthrough left at its default.
      yield* kernel.invoke(notificationsSetQuietHours, { quiet: { zone: 'UTC', days: ['thursday'], start: '00:00', end: '23:00' } }).pipe(withInvocation(alice))
      const blocking = yield* kernel.invoke(notificationsSendTest, { kind: 'accounts.device-login-waiting' }).pipe(withInvocation(alice))
      assert.deepStrictEqual(blocking.channels, ['desktop', 'in-app'])
      assert.deepStrictEqual(blocking.held ?? [], [])
      const failed = yield* kernel.invoke(notificationsSendTest, { kind: 'disk.lowSpace' }).pipe(withInvocation(alice))
      assert.deepStrictEqual(failed.channels, ['in-app'])
      assert.deepStrictEqual(failed.held, [{ channel: 'desktop', reason: 'quiet-hours' }])
      assert.lengthOf(sent, 2)
    }).pipe(Effect.scoped, Effect.provide(database)),
  )
})
