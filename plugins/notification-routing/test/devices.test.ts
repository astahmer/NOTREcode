import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { CallerGrant, CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { notifyRoute, type RouteRequest } from '@notrecode/runtime-contracts/notifications'
import { Effect, Schema } from 'effect'
import { notificationsPreferences, notificationsSetPreference, notificationsSetQuietHours } from '../src/contracts.ts'
import { notificationRoutingPlugin } from '../src/index.ts'

const database = temporaryDatabase('routing-devices.db')

const alice = human('alice')
const guest = human('guest', { installation: 'guest-browser', correlationId: 'corr-guest' })

/**
 * `push.list` as the web-push plugin serves it, per caller: each subscription is one device (a phone's installed app, a
 * laptop browser). The router reaches it by id, so this stands in for the inbox package it never imports.
 */
const pushListStub = defineOperation({
  id: 'push.list',
  kind: 'query',
  input: Schema.Struct({ endpoint: Schema.optionalKey(Schema.String) }),
  output: Schema.Struct({
    subscriptions: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        origin: Schema.String,
        label: Schema.NullOr(Schema.String),
        createdAt: Schema.Int,
        lastDeliveredAt: Schema.NullOr(Schema.Int),
        failures: Schema.Int,
      }),
    ),
  }),
})

const devicesByParticipant: Record<string, ReadonlyArray<{ readonly id: string; readonly label: string }>> = {
  alice: [
    { id: 'sub-phone', label: 'iPhone · Safari · app' },
    { id: 'sub-laptop', label: 'Linux · Chrome' },
  ],
  guest: [{ id: 'sub-guest', label: 'Android · Chrome' }],
}

const pushStub = definePlugin({
  id: 'push-stub',
  version: '1',
  operations: [pushListStub],
  setup: Effect.succeed([
    contribute(pushListStub).impl({
      name: 'stub',
      strength: 'default',
      run: () =>
        Effect.map(CurrentInvocation, invocation => ({
          subscriptions: (devicesByParticipant[invocation.participant.id] ?? []).map(device => ({
            id: device.id,
            origin: 'https://fcm.googleapis.com',
            label: device.label,
            createdAt: 1,
            lastDeliveredAt: null,
            failures: 0,
          })),
        })),
    }),
  ]),
})

const scenario = <A, E>(channels: ReadonlyArray<string>, body: (kernel: Effect.Success<ReturnType<typeof makeKernel>>) => Effect.Effect<A, E>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const kernel = yield* makeKernel([
        pushStub,
        notificationRoutingPlugin({ channels, kinds: [{ id: 'web.access-request', title: 'A browser asks to sign in', severity: 'blocking' }] }),
      ])
      return yield* body(kernel)
    }),
  ).pipe(Effect.provide(database))

const request = (patch: Partial<RouteRequest> = {}): RouteRequest => ({
  audience: { _tag: 'Participant', participant: 'alice' },
  kind: 'web.access-request',
  severity: 'blocking',
  subject: { kind: 'web.access-request', id: 'req-1' },
  ...patch,
})

const decisionOf = (outcome: typeof notifyRoute.output.Type, channel: string) => {
  if (outcome._tag !== 'Routed') throw new Error(`not routed: ${outcome._tag}`)
  return outcome.recipients[0]?.channels.find(decision => decision.channel === channel)
}

describe('per-device notification settings (VISION §6.29)', () => {
  it.effect('the view lists each push device by its label, and the device grid narrows the account answer', () =>
    scenario(['in-app', 'desktop', 'push'], kernel =>
      Effect.gen(function* () {
        yield* kernel.invoke(notificationsSetPreference, { kind: '*', channel: 'push', decision: 'muted', device: 'sub-phone' }).pipe(withInvocation(alice))
        const view = yield* kernel.invoke(notificationsPreferences, {}).pipe(withInvocation(alice))
        assert.deepStrictEqual(view.devices, [
          { id: 'sub-phone', label: 'iPhone · Safari · app' },
          { id: 'sub-laptop', label: 'Linux · Chrome' },
        ])
        const cell = (device: string, kind: string) =>
          view.deviceEffective?.find(entry => entry.device === device && entry.kind === kind && entry.channel === 'push')
        assert.deepInclude(cell('sub-phone', 'web.access-request'), { decision: 'muted', reason: 'mute' })
        assert.deepInclude(cell('sub-laptop', 'web.access-request'), { decision: 'enabled', reason: 'default' })
        // The account grid is untouched by a device rule.
        assert.deepInclude(
          view.effective.find(entry => entry.kind === 'web.access-request' && entry.channel === 'push'),
          { decision: 'enabled' },
        )

        // The account row is the ceiling: muted there, no device reads enabled.
        const muted = yield* kernel
          .invoke(notificationsSetPreference, { kind: 'web.access-request', channel: 'push', decision: 'muted' })
          .pipe(withInvocation(alice))
        assert.deepInclude(
          muted.deviceEffective?.find(entry => entry.device === 'sub-laptop' && entry.kind === 'web.access-request' && entry.channel === 'push'),
          { decision: 'muted' },
        )
      }),
    ),
  )

  it.effect("a device's own quiet window holds that device's push while the other device still gets it", () =>
    scenario(['in-app', 'push'], kernel =>
      Effect.gen(function* () {
        // Every day, all day but one minute.
        const always = {
          zone: 'UTC',
          days: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'] as const,
          start: '00:00',
          end: '23:59',
          breakthrough: false,
        }
        const view = yield* kernel
          .invoke(notificationsSetQuietHours, { quiet: { ...always, days: [...always.days] }, device: 'sub-phone' })
          .pipe(withInvocation(alice))
        assert.deepStrictEqual(
          view.quietWindows.map(window => window.device),
          ['sub-phone'],
        )
        const phone = yield* kernel.invoke(notifyRoute, request({ channels: ['push'], device: 'sub-phone' })).pipe(withInvocation(alice))
        const laptop = yield* kernel.invoke(notifyRoute, request({ channels: ['push'], device: 'sub-laptop' })).pipe(withInvocation(alice))
        const account = yield* kernel.invoke(notifyRoute, request({ channels: ['push'] })).pipe(withInvocation(alice))
        assert.strictEqual(decisionOf(laptop, 'push')?.decision, 'deliver')
        assert.strictEqual(decisionOf(account, 'push')?.decision, 'deliver')
        // The test clock reads 1970-01-01 00:00 UTC, inside the phone's window.
        assert.deepStrictEqual(decisionOf(phone, 'push'), { channel: 'push', decision: 'suppress', reason: 'quiet-hours' })
      }),
    ),
  )

  it.effect('a paired browser may write a device row for its own push subscription, never for somebody else’s', () =>
    scenario(['in-app', 'push'], kernel =>
      Effect.gen(function* () {
        const grant = new Set([notificationsSetPreference.id])
        const own = yield* kernel
          .invoke(notificationsSetPreference, { kind: '*', channel: 'push', decision: 'muted', device: 'sub-guest' })
          .pipe(withInvocation(guest), Effect.provideService(CallerGrant, grant))
        assert.deepStrictEqual(
          own.rules.map(rule => rule.device),
          ['sub-guest'],
        )
        assert.deepStrictEqual(own.devices, [{ id: 'sub-guest', label: 'Android · Chrome' }])
        const refused = yield* kernel
          .invoke(notificationsSetPreference, { kind: '*', channel: 'push', decision: 'muted', device: 'sub-phone' })
          .pipe(withInvocation(guest), Effect.provideService(CallerGrant, grant), Effect.flip)
        assert.strictEqual(refused._tag, 'NotificationSettingDenied')
      }),
    ),
  )
})

describe('email is opt-in (VISION §6.5)', () => {
  it.effect('with no rule email reads off and routes suppressed; a rule turns it on for that kind', () =>
    scenario(['in-app', 'desktop', 'email'], kernel =>
      Effect.gen(function* () {
        const view = yield* kernel.invoke(notificationsPreferences, {}).pipe(withInvocation(alice))
        assert.deepInclude(
          view.effective.find(entry => entry.kind === '*' && entry.channel === 'email'),
          { decision: 'muted', reason: 'default' },
        )
        assert.deepInclude(
          view.effective.find(entry => entry.kind === '*' && entry.channel === 'desktop'),
          { decision: 'enabled', reason: 'default' },
        )
        const before = yield* kernel.invoke(notifyRoute, request({ channels: ['email'] })).pipe(withInvocation(alice))
        assert.deepStrictEqual(decisionOf(before, 'email'), { channel: 'email', decision: 'suppress', reason: 'default' })

        yield* kernel.invoke(notificationsSetPreference, { kind: 'web.access-request', channel: 'email', decision: 'enabled' }).pipe(withInvocation(alice))
        const after = yield* kernel.invoke(notifyRoute, request({ channels: ['email'] })).pipe(withInvocation(alice))
        assert.deepStrictEqual(decisionOf(after, 'email'), { channel: 'email', decision: 'deliver', reason: 'preference' })
      }),
    ),
  )
})

describe('explicit email beats an every-channel rule (M51, D128)', () => {
  it.effect('an every-channel rule that turns a kind on never switches off the email the person turned on for it', () =>
    scenario(['in-app', 'desktop', 'email'], kernel =>
      Effect.gen(function* () {
        // Email turned on for the whole access namespace, then "every channel on" for one kind of it: the kind rule is
        // more specific, but it names no channel, and only a rule naming email decides an opt-in channel.
        yield* kernel.invoke(notificationsSetPreference, { kind: 'web.*', channel: 'email', decision: 'enabled' }).pipe(withInvocation(alice))
        const view = yield* kernel
          .invoke(notificationsSetPreference, { kind: 'web.access-request', channel: '*', decision: 'enabled' })
          .pipe(withInvocation(alice))
        const routed = yield* kernel.invoke(notifyRoute, request({ channels: ['email'] })).pipe(withInvocation(alice))
        assert.deepStrictEqual(decisionOf(routed, 'email'), { channel: 'email', decision: 'deliver', reason: 'preference' })
        assert.deepInclude(
          view.effective.find(entry => entry.kind === 'web.access-request' && entry.channel === 'email'),
          { decision: 'enabled', reason: 'preference' },
        )
      }),
    ),
  )

  it.effect('an every-channel mute still silences email, and an every-channel rule alone never turns it on', () =>
    scenario(['in-app', 'desktop', 'email'], kernel =>
      Effect.gen(function* () {
        yield* kernel.invoke(notificationsSetPreference, { kind: '*', channel: '*', decision: 'enabled' }).pipe(withInvocation(alice))
        const alone = yield* kernel.invoke(notifyRoute, request({ channels: ['email'] })).pipe(withInvocation(alice))
        assert.deepStrictEqual(decisionOf(alone, 'email'), { channel: 'email', decision: 'suppress', reason: 'default' })
        yield* kernel.invoke(notificationsSetPreference, { kind: 'web.*', channel: 'email', decision: 'enabled' }).pipe(withInvocation(alice))
        yield* kernel.invoke(notificationsSetPreference, { kind: 'web.access-request', channel: '*', decision: 'muted' }).pipe(withInvocation(alice))
        const muted = yield* kernel.invoke(notifyRoute, request({ channels: ['email'] })).pipe(withInvocation(alice))
        assert.deepStrictEqual(decisionOf(muted, 'email'), { channel: 'email', decision: 'suppress', reason: 'mute' })
      }),
    ),
  )
})
