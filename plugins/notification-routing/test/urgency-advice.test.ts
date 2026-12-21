import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { Effect, Ref, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { inAppChannel, notifyRoute, type RouteChannelDecision, type RouteOutcome, type RouteRequest } from '@notrecode/runtime-contracts/notifications'
import { notificationsPreferences, notificationsSetPreference, notificationsSetQuietHours } from '../src/contracts.ts'
import { notificationRoutingPlugin, type NotificationRoutingOptions } from '../src/index.ts'

/** A fresh SQLite file per test: quiet windows are rows, and no test may see another's. */
const database = temporaryDatabase('urgency-advice.db')

const alice = human('alice')
const bob = human('bob')

/** Wednesday 2026-01-07 23:30 in Paris: inside a `22:00`–`07:00` window opened that day. */
const insideQuietHours = Date.UTC(2026, 0, 7, 22, 30)

/** Everything these tests install: the person's record and two channels that interrupt. */
const installationChannels = [inAppChannel, 'desktop', 'phone']

/**
 * A rules judge standing in for `decide.ask`: no model, one deterministic rule over the evidence. It is a real
 * implementation of the seam, loaded instead of `@notrecode/decide`, which is why the router reaches the judge by
 * operation id and depends on no decide package.
 */
const RulesAsk = defineOperation({
  id: 'decide.ask',
  kind: 'mutation',
  description: 'A rules judge: calls a `runs.failed` notification urgent, and every other kind routine.',
  input: Schema.Struct({
    question: Schema.String,
    criteria: Schema.String,
    evidence: Schema.optionalKey(Schema.String),
  }),
  output: Schema.Struct({
    verdict: Schema.String,
    reason: Schema.String,
    decidedBy: Schema.String,
    model: Schema.NullOr(Schema.String),
    costMicros: Schema.Int,
  }),
})

/** Counts every call in `calls`, so a test can prove the judge was never asked, or asked once. `abstains` answers outside the seam. */
const rulesJudge = (options: { readonly calls: Ref.Ref<number>; readonly abstains?: boolean }) =>
  definePlugin({
    id: 'notification-routing-test-rules-judge',
    version: '0.0.0',
    operations: [RulesAsk],
    setup: Effect.succeed([
      contribute(RulesAsk).impl({
        name: 'rules',
        strength: 'default',
        run: input => {
          const urgent = (input.evidence ?? '').includes('kind: runs.failed')
          return Ref.update(options.calls, count => count + 1).pipe(
            Effect.as({
              verdict: options.abstains === true ? 'abstain' : urgent ? 'pass' : 'fail',
              reason: urgent ? 'the run this person started failed, so they should hear it now' : 'a routine status update can wait for daylight',
              decidedBy: 'notification-routing-test/rules-judge',
              model: null,
              costMicros: 0,
            }),
          )
        },
      }),
    ]),
  })

const request = (patch: Partial<RouteRequest> = {}): RouteRequest => ({
  audience: { _tag: 'Caller' },
  kind: 'runs.failed',
  severity: 'failed',
  subject: { kind: 'run', id: 'r1' },
  channels: [inAppChannel, 'desktop'],
  ...patch,
})

type StoredWindow = NonNullable<typeof notificationsSetQuietHours.input.Type.quiet>

const weeklyWindow = (patch: Partial<StoredWindow> = {}): StoredWindow => ({
  zone: 'Europe/Paris',
  days: ['wednesday'],
  start: '22:00',
  end: '07:00',
  ...patch,
})

/** Stores one quiet window for the caller through the plugin's own setting operation. */
const setQuietHours = (kernel: KernelShape, quiet: StoredWindow) => kernel.invoke(notificationsSetQuietHours, { quiet }).pipe(withInvocation(alice))

interface Tools {
  readonly kernel: KernelShape
  readonly calls: Ref.Ref<number>
  readonly route: (request?: RouteRequest) => Effect.Effect<RouteOutcome, unknown>
}

/**
 * Boots the routing adapter plus the rules judge over a real SQLite file, and hands the body the registry, the judge's
 * call counter and a `route` helper that asks as the person at this keyboard.
 */
const scenario = <A, E>(options: NotificationRoutingOptions, body: (tools: Tools) => Effect.Effect<A, E>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const calls = yield* Ref.make(0)
      const kernel = yield* makeKernel([notificationRoutingPlugin({ channels: installationChannels, ...options }), rulesJudge({ calls })])
      return yield* body({
        kernel,
        calls,
        route: (input = request()) => kernel.invoke(notifyRoute, input).pipe(withInvocation(alice)),
      })
    }),
  ).pipe(Effect.provide(database))

/** The one recipient's decisions, in the order the router answered them. */
const channelsOf = (outcome: RouteOutcome): ReadonlyArray<RouteChannelDecision> => {
  assert.strictEqual(outcome._tag, 'Routed')
  if (outcome._tag !== 'Routed') throw new Error('the adapter refused to route')
  const [recipient] = outcome.recipients
  if (recipient === undefined) throw new Error('no recipient')
  return recipient.channels
}

/** The urgency the router recorded for the one recipient, and the implementation that answered. */
const adviceOf = (outcome: RouteOutcome) => {
  assert.strictEqual(outcome._tag, 'Routed')
  if (outcome._tag !== 'Routed') throw new Error('the adapter refused to route')
  return outcome.recipients[0]?.advice
}

/** One channel's decision, wherever the in-app row ended up in the order. */
const channelOf = (outcome: RouteOutcome, channel: string) => channelsOf(outcome).find(decision => decision.channel === channel)

describe('notification routing urgency advice', () => {
  it.effect('a test notice never asks the judge: a test spends no model credits, and quiet hours answer it alone', () =>
    scenario({ urgencyAdvice: 'decide' }, ({ kernel, route, calls }) =>
      Effect.gen(function* () {
        yield* setQuietHours(kernel, weeklyWindow({ breakthroughByAdvice: true }))
        yield* TestClock.setTime(insideQuietHours)
        const test = yield* route(request({ subject: { kind: 'test', id: 't1' } }))
        assert.strictEqual(yield* Ref.get(calls), 0, 'no judge for a test')
        assert.isUndefined(adviceOf(test))
        assert.deepStrictEqual(channelOf(test, 'desktop'), { channel: 'desktop', decision: 'suppress', reason: 'quiet-hours' })
      }),
    ),
  )

  it.effect('is off by default: a quiet window never asks a judge and the push stays suppressed', () =>
    scenario({}, ({ kernel, route, calls }) =>
      Effect.gen(function* () {
        yield* setQuietHours(kernel, weeklyWindow())
        yield* TestClock.setTime(insideQuietHours)
        assert.deepStrictEqual(channelOf(yield* route(), 'desktop'), { channel: 'desktop', decision: 'suppress', reason: 'quiet-hours' })
        assert.strictEqual(yield* Ref.get(calls), 0, 'an installation that never opted in asks no judge')
        assert.isUndefined(adviceOf(yield* route()), 'and records no advice')
      }),
    ),
  )

  it.effect('records an urgent advice while quiet hours hold, then delivers on it once the person allows advice through', () =>
    scenario({ urgencyAdvice: 'decide' }, ({ kernel, route }) =>
      Effect.gen(function* () {
        yield* setQuietHours(kernel, weeklyWindow())
        yield* TestClock.setTime(insideQuietHours)
        const held = yield* route()
        assert.deepStrictEqual(channelOf(held, 'desktop'), { channel: 'desktop', decision: 'suppress', reason: 'quiet-hours' })
        assert.deepStrictEqual(adviceOf(held), {
          urgency: 'urgent',
          reason: 'the run this person started failed, so they should hear it now',
          decidedBy: 'notification-routing-test/rules-judge',
        })
        assert.deepStrictEqual(channelsOf(held)[0], { channel: inAppChannel, decision: 'deliver', reason: 'default' }, 'the record still arrives')

        // The person now allows the judge's advice to break through this very window.
        yield* setQuietHours(kernel, weeklyWindow({ breakthroughByAdvice: true }))
        const broke = yield* route(request({ channels: ['desktop', inAppChannel] }))
        assert.deepStrictEqual(channelOf(broke, 'desktop'), { channel: 'desktop', decision: 'deliver', reason: 'advice' })
        assert.strictEqual(channelsOf(broke)[0]?.channel, inAppChannel, 'the in-app row is ordered first for an urgent notification')
      }),
    ),
  )

  it.effect('never overrides a mute or a channel preference, whichever answer the judge gives', () =>
    scenario({ urgencyAdvice: 'decide' }, ({ kernel, route }) =>
      Effect.gen(function* () {
        yield* setQuietHours(kernel, weeklyWindow({ breakthroughByAdvice: true }))
        yield* TestClock.setTime(insideQuietHours)
        yield* kernel.invoke(notificationsSetPreference, { kind: 'runs.*', channel: 'desktop', decision: 'muted' }).pipe(withInvocation(alice))
        assert.deepStrictEqual(channelOf(yield* route(), 'desktop'), { channel: 'desktop', decision: 'suppress', reason: 'mute' })
        // A device that cannot use the channel stays suppressed too: availability is a fact, not an advice.
        yield* kernel.invoke(notificationsSetPreference, { kind: 'runs.*', channel: 'desktop', decision: 'enabled' }).pipe(withInvocation(alice))
        yield* kernel.invoke(notificationsSetPreference, { kind: 'runs.*', channel: 'phone', decision: 'unavailable' }).pipe(withInvocation(alice))
        const phoneRoute = yield* route(request({ channels: [inAppChannel, 'desktop', 'phone'] }))
        assert.deepStrictEqual(channelOf(phoneRoute, 'phone'), { channel: 'phone', decision: 'suppress', reason: 'permission' })
        // A routine notification is not urgent, so the advice never delivers either.
        const routine = yield* route(request({ kind: 'runs.finished', severity: 'info' }))
        assert.deepStrictEqual(channelOf(routine, 'desktop'), { channel: 'desktop', decision: 'suppress', reason: 'quiet-hours' })
        assert.strictEqual(adviceOf(routine)?.urgency, 'routine')
      }),
    ),
  )

  it.effect('asks one judge per notification, not per channel, and reuses the answer for one kind and subject', () =>
    scenario({ urgencyAdvice: 'decide' }, ({ kernel, route, calls }) =>
      Effect.gen(function* () {
        yield* setQuietHours(kernel, weeklyWindow({ breakthroughByAdvice: true }))
        yield* TestClock.setTime(insideQuietHours)
        const routed = yield* route(request({ channels: [inAppChannel, 'desktop', 'phone'] }))
        assert.deepStrictEqual(
          channelsOf(routed).map(channel => channel.decision),
          ['deliver', 'deliver', 'deliver'],
        )
        assert.strictEqual(yield* Ref.get(calls), 1, 'three channels, one question')
        yield* route()
        assert.strictEqual(yield* Ref.get(calls), 1, 'the same kind and subject inside the window asks nothing new')
        yield* route(request({ subject: { kind: 'run', id: 'r2' } }))
        assert.strictEqual(yield* Ref.get(calls), 2, 'another subject is another question')
      }),
    ),
  )

  it.effect('abstains to the rule it replaces: an unreadable answer keeps the push suppressed and records no advice', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const calls = yield* Ref.make(0)
        const kernel = yield* makeKernel([
          notificationRoutingPlugin({ channels: installationChannels, urgencyAdvice: 'decide' }),
          rulesJudge({ calls, abstains: true }),
        ])
        yield* setQuietHours(kernel, weeklyWindow({ breakthroughByAdvice: true }))
        yield* TestClock.setTime(insideQuietHours)
        const outcome = yield* kernel.invoke(notifyRoute, request()).pipe(withInvocation(alice))
        assert.deepStrictEqual(channelOf(outcome, 'desktop'), { channel: 'desktop', decision: 'suppress', reason: 'quiet-hours' })
        assert.isUndefined(adviceOf(outcome))
        assert.strictEqual(yield* Ref.get(calls), 1)
      }),
    ).pipe(Effect.provide(database)),
  )

  it.effect('asks only about a recipient whose own window is quiet, and answers with the person who allowed it', () =>
    scenario({ urgencyAdvice: 'decide' }, ({ kernel, route, calls }) =>
      Effect.gen(function* () {
        // Alice is quiet; bob has no window at all, so his push is unaffected and nobody judges it.
        yield* setQuietHours(kernel, weeklyWindow())
        yield* TestClock.setTime(insideQuietHours)
        const bobRoute = yield* kernel.invoke(notifyRoute, request({ audience: { _tag: 'Participant', participant: 'bob' } })).pipe(withInvocation(alice))
        assert.deepStrictEqual(channelOf(bobRoute, 'desktop'), { channel: 'desktop', decision: 'deliver', reason: 'default' })
        assert.isUndefined(adviceOf(bobRoute), 'no quiet window, no question')
        assert.strictEqual(yield* Ref.get(calls), 0)
        // Alice's own route still asks, once.
        yield* route()
        assert.strictEqual(yield* Ref.get(calls), 1)
        assert.deepStrictEqual((yield* kernel.invoke(notificationsPreferences, {}).pipe(withInvocation(bob))).quietWindows, [])
      }),
    ),
  )
})
