import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { CallerGrant, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { renderOutput } from '@notrecode/runtime-contracts/render'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { notifyRoute, type RouteOutcome, type RouteRequest, NotificationRoutes } from '@notrecode/runtime-contracts/notifications'
import {
  notificationsMute,
  notificationsPreferences,
  notificationsSetPreference,
  notificationsSetQuietHours,
  notificationsUnmute,
  notificationsSendTest,
} from '../src/contracts.ts'
import { notificationRoutingPlugin, type NotificationRoutingOptions } from '../src/index.ts'
import { sendTestRender } from '../src/plugin.ts'
import { makePreferencesStore, PreferenceRules, type Principal, type RuleInput, type RuleRecord } from '../src/preferences-store.ts'

/** A fresh SQLite file per test: preferences are rows, and no test may see another's. */
const database = temporaryDatabase('routing.db')

/** Reads the marks a plugin contributes with exposeTools, so the adapter's own exposure load without the MCP plugin. */
const exposureBase = definePlugin({
  id: 'exposure-base',
  version: '1.0.0',
  operations: [toolsExposed],
  setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

const alice = human('alice')
const phone = human('alice', { installation: 'phone', correlationId: 'corr-phone' })
const bobCaller = human('bob')

/** The row the person at this keyboard owns, and the one the same person owns from a paired phone. */
const alicePrincipal: Principal = { participant: 'alice', installation: null }
const bobPrincipal: Principal = { participant: 'bob', installation: null }

const request = (patch: Partial<RouteRequest> = {}): RouteRequest => ({
  audience: { _tag: 'Participant', participant: 'bob' },
  kind: 'runs.failed',
  severity: 'failed',
  subject: { kind: 'run', id: 'r1' },
  channels: ['in-app', 'desktop'],
  ...patch,
})

const rule = (patch: Partial<RuleInput> = {}): RuleInput => ({
  kind: '*',
  subject: null,
  channel: '*',
  decision: 'muted',
  device: null,
  ...patch,
})

interface RoutingTools {
  /** The registry, for a caller-restricted call the adapter itself must refuse. */
  readonly kernel: KernelShape
  readonly store: ReturnType<typeof makePreferencesStore>
  readonly route: (options?: { readonly request?: RouteRequest; readonly as?: Invocation }) => Effect.Effect<RouteOutcome, unknown>
}

/** Boots the routing adapter over a real SQLite file, then runs the body against its registry and its store. */
const scenario = <A, E>(options: NotificationRoutingOptions, body: (tools: RoutingTools) => Effect.Effect<A, E>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const kernel = yield* makeKernel([exposureBase, notificationRoutingPlugin({ channels: installationChannels, ...options })])
      const store = makePreferencesStore({ sql: yield* SqlClient.SqlClient })
      return yield* body({
        kernel,
        store,
        route: (input = {}) => kernel.invoke(notifyRoute, input.request ?? request()).pipe(withInvocation(input.as ?? alice)),
      })
    }),
  ).pipe(Effect.provide(database))

/** A kernel that loads one plugin and hands the effect its registry, for the no-adapter path. */
const withKernel = <A, E>(plugins: Parameters<typeof makeKernel>[0], effect: Effect.Effect<A, E, Kernel>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const kernel = yield* makeKernel(plugins)
      return yield* Effect.provideService(effect, Kernel, kernel)
    }),
  )

const bare = definePlugin({ id: 'bare', version: '1', setup: Effect.succeed([]) })

/** The two channels these tests install: an in-app record and one external popup. */
const installationChannels = ['in-app', 'desktop']

const channelsOf = (outcome: RouteOutcome) => {
  assert.strictEqual(outcome._tag, 'Routed')
  if (outcome._tag !== 'Routed') throw new Error('the adapter refused to route')
  assert.lengthOf(outcome.recipients, 1)
  const [recipient] = outcome.recipients
  if (recipient === undefined) throw new Error('no recipient')
  return recipient.channels
}

describe('notification routing', () => {
  it.effect('routes an explicit participant and the caller with no inbox and no channel registered', () =>
    scenario({}, ({ route }) =>
      Effect.gen(function* () {
        assert.deepStrictEqual(yield* route(), {
          _tag: 'Routed',
          recipients: [
            {
              participant: { id: 'bob', kind: 'human', installation: null },
              channels: [
                { channel: 'in-app', decision: 'deliver', reason: 'default' },
                { channel: 'desktop', decision: 'deliver', reason: 'default' },
              ],
            },
          ],
        })
        const caller = yield* route({ request: request({ audience: { _tag: 'Caller' } }) })
        assert.strictEqual(caller._tag, 'Routed')
        if (caller._tag === 'Routed') assert.strictEqual(caller.recipients[0]?.participant.id, 'alice')
      }),
    ),
  )

  it.effect('answers NoAdapter when nothing implements routing, never a fabricated delivery', () =>
    withKernel([exposureBase, bare], NotificationRoutes.route(request())).pipe(Effect.map(outcome => assert.deepStrictEqual(outcome, { _tag: 'NoAdapter' }))),
  )

  it.effect('refuses to guess an audience it has no resolver for, and routes through a composed one', () =>
    Effect.gen(function* () {
      const unsupported = yield* scenario({}, ({ route }) => route({ request: request({ audience: { _tag: 'Team', team: 't1' } }) }))
      assert.strictEqual(unsupported._tag, 'Unsupported')
      if (unsupported._tag === 'Unsupported') {
        assert.strictEqual(unsupported.audience, 'Team')
        assert.include(unsupported.hint, 'resolver')
      }
      const routed = yield* scenario({ resolveAudience: () => Effect.succeed([{ id: 'bob', kind: 'human', installation: null }]) }, ({ route }) =>
        route({ request: request({ audience: { _tag: 'Thread', thread: 'th1' } }) }),
      )
      assert.strictEqual(routed._tag, 'Routed')
      if (routed._tag === 'Routed') assert.strictEqual(routed.recipients[0]?.participant.id, 'bob')
    }),
  )

  it.effect('prefers the most specific rule: subject, then device, then exact kind, namespace, and exact channel', () =>
    Effect.sync(() => {
      const base = { kind: 'runs.failed', subject: { kind: 'run', id: 'r1' }, channel: 'desktop', device: 'phone' } as const
      const stored = (patch: Partial<RuleInput>): RuleRecord => ({ ...rule(patch), updatedAt: 1 })
      // An exact kind outranks the namespace wildcard that covers the same kind.
      assert.deepStrictEqual(PreferenceRules.decide({ ...base, rules: [stored({ kind: 'runs.*' }), stored({ kind: 'runs.failed', decision: 'enabled' })] }), {
        decision: 'enabled',
        reason: 'preference',
      })
      // A device rule outranks the account rule.
      assert.deepStrictEqual(
        PreferenceRules.decide({ ...base, rules: [stored({ kind: 'runs.failed', decision: 'enabled' }), stored({ kind: 'runs.failed', device: 'phone' })] }),
        { decision: 'muted', reason: 'mute' },
      )
      // An exact channel rule only covers that channel: the other channel keeps the default.
      assert.deepStrictEqual(
        PreferenceRules.decide({ ...base, channel: 'web-push', rules: [stored({ kind: 'runs.failed', channel: 'desktop', decision: 'enabled' })] }),
        {
          decision: 'enabled',
          reason: 'default',
        },
      )
      // A subject rule only covers the subject it names.
      assert.deepStrictEqual(PreferenceRules.decide({ ...base, rules: [stored({ kind: 'runs.failed', subject: { kind: 'run', id: 'r2' } })] }), {
        decision: 'enabled',
        reason: 'default',
      })
    }),
  )

  it.effect('ranks a narrower namespace above a broader one, and keeps every other precedence step where it was', () =>
    Effect.sync(() => {
      const base = { kind: 'runs.failure.tools', subject: { kind: 'run', id: 'r1' }, channel: 'desktop', device: 'phone' } as const
      const stored = (patch: Partial<RuleRecord>): RuleRecord => ({
        kind: '*',
        subject: null,
        channel: '*',
        decision: 'muted',
        device: null,
        updatedAt: 1,
        ...patch,
      })
      // Depth is the only thing the namespace adds: two rules naming the same namespace still go to the newest.
      assert.deepStrictEqual(
        PreferenceRules.decide({ ...base, rules: [stored({ kind: 'runs.*', decision: 'enabled' }), stored({ kind: 'runs.*', updatedAt: 2 })] }),
        { decision: 'muted', reason: 'mute' },
      )
      // A deeper namespace outranks a shallower one, and a global `*` stays the widest of every wildcard.
      assert.deepStrictEqual(
        PreferenceRules.decide({
          ...base,
          rules: [stored({ kind: '*' }), stored({ kind: 'runs.*' }), stored({ kind: 'runs.failure.*', decision: 'enabled' })],
        }),
        { decision: 'enabled', reason: 'preference' },
      )
      // An exact kind outranks the narrowest wildcard that covers it.
      assert.deepStrictEqual(
        PreferenceRules.decide({ ...base, rules: [stored({ kind: 'runs.failure.*', decision: 'enabled' }), stored({ kind: 'runs.failure.tools' })] }),
        { decision: 'muted', reason: 'mute' },
      )
      // A channel the device cannot use is a fact, not a preference: a wildcard `unavailable` still suppresses.
      assert.deepStrictEqual(
        PreferenceRules.decide({
          ...base,
          rules: [stored({ kind: 'runs.failure.*', decision: 'enabled' }), stored({ kind: 'runs.*', decision: 'unavailable' })],
        }),
        { decision: 'unavailable', reason: 'permission' },
      )
    }),
  )

  it.effect('silences interruptions for a mute while the in-app record still reaches the person', () =>
    scenario({}, ({ route, store }) =>
      Effect.gen(function* () {
        yield* store.saveRule({ principal: bobPrincipal, rule: rule({ kind: 'runs.*', decision: 'muted' }), at: 1 })
        assert.deepStrictEqual(channelsOf(yield* route()), [
          { channel: 'in-app', decision: 'deliver', reason: 'default' },
          { channel: 'desktop', decision: 'suppress', reason: 'mute' },
        ])
      }),
    ),
  )

  it.effect('holds a non-breaking event in quiet hours across midnight, and lets a blocking one through', () =>
    scenario({}, ({ route, store }) =>
      Effect.gen(function* () {
        yield* store.saveQuiet({
          principal: alicePrincipal,
          quiet: { zone: 'Europe/Paris', days: ['wednesday'], start: '22:00', end: '07:00' },
          device: null,
          at: 1,
        })
        // Wednesday 2026-01-07 23:30 in Paris.
        yield* TestClock.setTime(Date.UTC(2026, 0, 7, 22, 30))
        const quiet = { request: request({ audience: { _tag: 'Caller' as const } }) }
        assert.deepStrictEqual(channelsOf(yield* route(quiet)), [
          { channel: 'in-app', decision: 'deliver', reason: 'default' },
          { channel: 'desktop', decision: 'suppress', reason: 'quiet-hours' },
        ])
        // Blocking breaks through by default: the installation policy nobody overrode.
        assert.deepStrictEqual(channelsOf(yield* route({ request: request({ audience: { _tag: 'Caller' }, severity: 'blocking' }) })), [
          { channel: 'in-app', decision: 'deliver', reason: 'default' },
          { channel: 'desktop', decision: 'deliver', reason: 'breakthrough' },
        ])
        // Thursday 03:00 is still Wednesday's overnight window; Thursday 09:00 is past it.
        yield* TestClock.setTime(Date.UTC(2026, 0, 8, 2, 0))
        assert.strictEqual(channelsOf(yield* route(quiet))[1]?.decision, 'suppress')
        yield* TestClock.setTime(Date.UTC(2026, 0, 8, 8, 0))
        assert.strictEqual(channelsOf(yield* route(quiet))[1]?.decision, 'deliver')
      }),
    ),
  )

  it.effect('lets the person opt out of breaking through, whatever the installation policy says', () =>
    scenario({}, ({ route, store }) =>
      Effect.gen(function* () {
        yield* store.saveQuiet({
          principal: alicePrincipal,
          quiet: { zone: 'Europe/Paris', days: ['wednesday'], start: '22:00', end: '07:00', breakthrough: false },
          device: null,
          at: 1,
        })
        yield* TestClock.setTime(Date.UTC(2026, 0, 7, 22, 30))
        assert.deepStrictEqual(channelsOf(yield* route({ request: request({ audience: { _tag: 'Caller' }, severity: 'blocking' }) })), [
          { channel: 'in-app', decision: 'deliver', reason: 'default' },
          { channel: 'desktop', decision: 'suppress', reason: 'quiet-hours' },
        ])
      }),
    ),
  )

  it.effect('suppresses a channel the device cannot use, and one this installation has no adapter for', () =>
    scenario({}, ({ route, store }) =>
      Effect.gen(function* () {
        yield* store.saveRule({ principal: bobPrincipal, rule: rule({ kind: '*', channel: 'desktop', decision: 'unavailable', device: 'phone' }), at: 1 })
        // The phone's own row only covers answers for that device.
        assert.deepStrictEqual(channelsOf(yield* route({ request: request({ device: 'phone' }) }))[1], {
          channel: 'desktop',
          decision: 'suppress',
          reason: 'permission',
        })
        assert.deepStrictEqual(channelsOf(yield* route())[1], { channel: 'desktop', decision: 'deliver', reason: 'default' })
        assert.deepStrictEqual(channelsOf(yield* route({ request: request({ channels: ['in-app', 'email'] }) }))[1], {
          channel: 'email',
          decision: 'suppress',
          reason: 'permission',
        })
      }),
    ),
  )

  it.effect('keeps one installation apart from the same participant id on another', () =>
    scenario({}, ({ route, store }) =>
      Effect.gen(function* () {
        yield* store.saveRule({ principal: bobPrincipal, rule: rule({ kind: '*', decision: 'muted' }), at: 1 })
        assert.deepStrictEqual(channelsOf(yield* route({ as: phone })), [
          { channel: 'in-app', decision: 'deliver', reason: 'default' },
          { channel: 'desktop', decision: 'deliver', reason: 'default' },
        ])
        assert.strictEqual(channelsOf(yield* route())[1]?.decision, 'suppress')
      }),
    ),
  )

  it.effect('refuses to route for a transport caller that could otherwise enumerate recipients', () =>
    scenario({}, ({ kernel }) =>
      Effect.gen(function* () {
        const refused = yield* kernel.invoke(notifyRoute, request()).pipe(withInvocation(alice), Effect.provideService(CallerGrant, new Set([notifyRoute.id])))
        assert.strictEqual(refused._tag, 'Denied')
      }),
    ),
  )

  it.effect('re-reads the stored rows for every event instead of caching a snapshot a dropped update would stale', () =>
    scenario({}, ({ route, store }) =>
      Effect.gen(function* () {
        assert.strictEqual(channelsOf(yield* route())[1]?.decision, 'deliver')
        yield* store.saveRule({ principal: bobPrincipal, rule: rule({ kind: 'runs.failed', decision: 'muted' }), at: 2 })
        assert.deepStrictEqual(channelsOf(yield* route())[1], { channel: 'desktop', decision: 'suppress', reason: 'mute' })
        yield* store.clearMute({ principal: bobPrincipal, kind: 'runs.failed', subject: null, device: null })
        assert.strictEqual(channelsOf(yield* route())[1]?.decision, 'deliver')
      }),
    ),
  )

  it.effect('refuses to fan out past the configured recipient cap', () =>
    scenario(
      {
        maxRecipients: 1,
        resolveAudience: () =>
          Effect.succeed([
            { id: 'bob', kind: 'human', installation: null },
            { id: 'carol', kind: 'human', installation: null },
          ]),
      },
      ({ route }) =>
        Effect.map(route({ request: request({ audience: { _tag: 'Owner' } }) }), outcome => {
          assert.strictEqual(outcome._tag, 'Denied')
          if (outcome._tag === 'Denied') assert.include(outcome.message, 'over the 1')
        }),
    ),
  )
})

describe('notification preferences', () => {
  it.effect("reads only the calling person's own rules, never another person's", () =>
    scenario({}, ({ kernel }) =>
      Effect.gen(function* () {
        yield* kernel.invoke(notificationsSetPreference, { kind: 'runs.failed', channel: 'desktop', decision: 'muted' }).pipe(withInvocation(alice))
        const own = yield* kernel.invoke(notificationsPreferences, {}).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          own.rules.map(rule => [rule.kind, rule.channel, rule.decision]),
          [['runs.failed', 'desktop', 'muted']],
        )
        const other = yield* kernel.invoke(notificationsPreferences, {}).pipe(withInvocation(bobCaller))
        assert.deepStrictEqual(other.rules, [])
        assert.deepStrictEqual(other.quietWindows, [])
      }),
    ),
  )

  it.effect('applies a stored rule to the next routed event, and refuses to mute the in-app record', () =>
    scenario({}, ({ kernel, route }) =>
      Effect.gen(function* () {
        const refused = yield* kernel
          .invoke(notificationsSetPreference, { kind: '*', channel: 'in-app', decision: 'muted' })
          .pipe(withInvocation(alice), Effect.flip)
        assert.strictEqual(refused._tag, 'NotificationSettingInvalid')
        yield* kernel.invoke(notificationsSetPreference, { kind: 'runs.failed', channel: 'desktop', decision: 'muted' }).pipe(withInvocation(alice))
        assert.deepStrictEqual(channelsOf(yield* route({ request: request({ audience: { _tag: 'Caller' } }) }))[1], {
          channel: 'desktop',
          decision: 'suppress',
          reason: 'mute',
        })
      }),
    ),
  )

  it.effect("reads the installation's channels, its declared kinds and what each kind gets on each channel", () =>
    scenario(
      {
        kinds: [
          { id: 'runs.failed', title: 'A run failed', severity: 'failed' },
          { id: 'questions.asked', title: 'An agent asks you a question', severity: 'blocking' },
        ],
      },
      ({ kernel }) =>
        Effect.gen(function* () {
          yield* kernel.invoke(notificationsSetPreference, { kind: 'runs.failed', channel: 'desktop', decision: 'muted' }).pipe(withInvocation(alice))
          // A subject's own mute narrows one item, so it never reads as the whole kind's answer.
          yield* kernel.invoke(notificationsMute, { subject: { kind: 'thread', id: 't1' } }).pipe(withInvocation(alice))
          const view = yield* kernel.invoke(notificationsMute, { kind: 'questions.*' }).pipe(withInvocation(alice))
          assert.deepStrictEqual(view.channels, ['in-app', 'desktop'])
          assert.deepStrictEqual(view.urgencyAdvice, 'off')
          assert.deepStrictEqual(view.kinds, [
            { id: 'runs.failed', title: 'A run failed', severity: 'failed' },
            { id: 'questions.asked', title: 'An agent asks you a question', severity: 'blocking' },
          ])
          assert.deepStrictEqual(
            view.effective.map(cell => [cell.kind, cell.channel, cell.decision, cell.reason]),
            [
              ['*', 'in-app', 'enabled', 'default'],
              ['*', 'desktop', 'enabled', 'default'],
              ['runs.failed', 'in-app', 'enabled', 'default'],
              ['runs.failed', 'desktop', 'muted', 'mute'],
              ['questions.asked', 'in-app', 'enabled', 'default'],
              ['questions.asked', 'desktop', 'muted', 'mute'],
            ],
          )
          // The read answers the same grid the writes return.
          assert.deepStrictEqual((yield* kernel.invoke(notificationsPreferences, {}).pipe(withInvocation(alice))).effective, view.effective)
        }),
    ),
  )

  it.effect("lets the rule naming a kind's own namespace outrank a wilder namespace written after it", () =>
    scenario({}, ({ route, store }) =>
      Effect.gen(function* () {
        yield* store.saveRule({ principal: bobPrincipal, rule: rule({ kind: 'runs.failure.*', decision: 'enabled' }), at: 1 })
        yield* store.saveRule({ principal: bobPrincipal, rule: rule({ kind: 'runs.*', decision: 'muted' }), at: 2 })
        // The narrow rule names `runs.failure`, so it wins even though the broad mute is newer.
        assert.deepStrictEqual(channelsOf(yield* route({ request: request({ kind: 'runs.failure.tools', channels: ['desktop'] }) })), [
          { channel: 'desktop', decision: 'deliver', reason: 'preference' },
        ])
        // Every kind the narrow rule does not name keeps the broad mute.
        assert.deepStrictEqual(channelsOf(yield* route({ request: request({ kind: 'runs.done', channels: ['desktop'] }) })), [
          { channel: 'desktop', decision: 'suppress', reason: 'mute' },
        ])
      }),
    ),
  )

  it.effect('refuses a selector or a quiet window that could never match', () =>
    scenario({}, ({ kernel }) =>
      Effect.gen(function* () {
        const badKind = yield* kernel
          .invoke(notificationsSetPreference, { kind: 'runs**', channel: 'desktop', decision: 'muted' })
          .pipe(withInvocation(alice), Effect.flip)
        assert.strictEqual(badKind._tag, 'NotificationSettingInvalid')
        const badChannel = yield* kernel
          .invoke(notificationsSetPreference, { kind: '*', channel: 'des*', decision: 'muted' })
          .pipe(withInvocation(alice), Effect.flip)
        assert.strictEqual(badChannel._tag, 'NotificationSettingInvalid')
        const unknownZone = yield* kernel
          .invoke(notificationsSetQuietHours, { quiet: { zone: 'Mars/Olympus', days: ['monday'], start: '22:00', end: '07:00' } })
          .pipe(withInvocation(alice), Effect.flip)
        assert.strictEqual(unknownZone._tag, 'QuietHoursZoneUnknown')
        const emptyWindow = yield* kernel
          .invoke(notificationsSetQuietHours, { quiet: { zone: 'Europe/Paris', days: ['monday'], start: '22:00', end: '22:00' } })
          .pipe(withInvocation(alice), Effect.flip)
        assert.strictEqual(emptyWindow._tag, 'NotificationSettingInvalid')
        const noDay = yield* kernel
          .invoke(notificationsSetQuietHours, { quiet: { zone: 'Europe/Paris', days: [], start: '22:00', end: '07:00' } })
          .pipe(withInvocation(alice), Effect.flip)
        assert.strictEqual(noDay._tag, 'NotificationSettingInvalid')
        // A refused setting stores nothing.
        assert.deepStrictEqual((yield* kernel.invoke(notificationsPreferences, {}).pipe(withInvocation(alice))).quietWindows, [])
      }),
    ),
  )

  it.effect('mutes and unmutes one kind for the caller, and needs a selector to mute anything', () =>
    scenario({}, ({ kernel, route }) =>
      Effect.gen(function* () {
        const silent = yield* kernel.invoke(notificationsMute, {}).pipe(withInvocation(alice), Effect.flip)
        assert.strictEqual(silent._tag, 'NotificationSettingInvalid')
        const muted = yield* kernel.invoke(notificationsMute, { kind: 'runs.failed' }).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          muted.rules.map(rule => [rule.kind, rule.channel, rule.decision]),
          [['runs.failed', '*', 'muted']],
        )
        assert.deepStrictEqual(channelsOf(yield* route({ request: request({ audience: { _tag: 'Caller' } }) }))[1], {
          channel: 'desktop',
          decision: 'suppress',
          reason: 'mute',
        })
        const unmuted = yield* kernel.invoke(notificationsUnmute, { kind: 'runs.failed' }).pipe(withInvocation(alice))
        assert.deepStrictEqual(unmuted.rules, [])
        assert.strictEqual(channelsOf(yield* route({ request: request({ audience: { _tag: 'Caller' } }) }))[1]?.decision, 'deliver')
      }),
    ),
  )

  it.effect('lets a paired device narrow its own row and refuses to rewrite the account row', () =>
    scenario({}, ({ kernel }) =>
      Effect.gen(function* () {
        const grant = new Set([notificationsSetPreference.id])
        const refused = yield* kernel
          .invoke(notificationsSetPreference, { kind: '*', channel: 'desktop', decision: 'muted' })
          .pipe(withInvocation(phone), Effect.provideService(CallerGrant, grant), Effect.flip)
        assert.strictEqual(refused._tag, 'NotificationSettingDenied')
        const own = yield* kernel
          .invoke(notificationsSetPreference, { kind: '*', channel: 'desktop', decision: 'muted', device: 'phone' })
          .pipe(withInvocation(phone), Effect.provideService(CallerGrant, grant))
        assert.deepStrictEqual(
          own.rules.map(rule => [rule.channel, rule.decision, rule.device]),
          [['desktop', 'muted', 'phone']],
        )
      }),
    ),
  )

  it.effect('lets a remote member turn email on for themselves, and nothing else on the account row (M51)', () =>
    scenario({ channels: [...installationChannels, 'email'] }, ({ kernel, route }) =>
      Effect.gen(function* () {
        const member = human('josselin')
        const grant = new Set([notificationsSetPreference.id, notificationsSetQuietHours.id, notificationsMute.id])
        const asMember = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(withInvocation(member), Effect.provideService(CallerGrant, grant))
        const on = yield* asMember(kernel.invoke(notificationsSetPreference, { kind: 'runs.failed', channel: 'email', decision: 'enabled' }))
        assert.deepStrictEqual(
          on.rules.map(rule => [rule.kind, rule.channel, rule.decision, rule.device]),
          [['runs.failed', 'email', 'enabled', null]],
          'the account row, scoped to the member who wrote it',
        )
        const mailed = yield* route({ request: request({ audience: { _tag: 'Participant', participant: 'josselin' }, channels: ['in-app', 'email'] }) })
        assert.deepStrictEqual(
          channelsOf(mailed)
            .filter(each => each.decision === 'deliver')
            .map(each => each.channel),
          ['in-app', 'email'],
        )
        const others = yield* route({ request: request({ channels: ['in-app', 'email'] }) })
        assert.deepStrictEqual(
          channelsOf(others)
            .filter(each => each.decision === 'deliver')
            .map(each => each.channel),
          ['in-app'],
          "another person's row is untouched",
        )

        const desktop = yield* asMember(kernel.invoke(notificationsSetPreference, { kind: '*', channel: 'desktop', decision: 'muted' })).pipe(Effect.flip)
        assert.strictEqual(desktop._tag, 'NotificationSettingDenied', 'only the opt-in channel opens the account row')
        const every = yield* asMember(kernel.invoke(notificationsSetPreference, { kind: '*', channel: '*', decision: 'enabled' })).pipe(Effect.flip)
        assert.strictEqual(every._tag, 'NotificationSettingDenied')
        const quiet = yield* asMember(kernel.invoke(notificationsSetQuietHours, { quiet: null })).pipe(Effect.flip)
        assert.strictEqual(quiet._tag, 'NotificationSettingDenied')
      }),
    ),
  )
})

/** `notifications.send` as the inbox serves it, recorded: what the test notice asked the real delivery path for. */
const sendStub = defineOperation({
  id: 'notifications.send',
  kind: 'mutation',
  input: Schema.Struct({ participant: Schema.Unknown, title: Schema.String, body: Schema.String, source: Schema.Unknown, route: Schema.Unknown }),
  output: Schema.Struct({}),
})

describe('notification test notices', () => {
  it.effect('sendTest publishes one labelled notice to the channels a kind row has checked (r84)', () => {
    const sent: Array<typeof sendStub.input.Type> = []
    const stub = definePlugin({
      id: 'send-stub',
      version: '1.0.0',
      operations: [sendStub],
      setup: Effect.succeed([contribute(sendStub).impl({ name: 'stub', strength: 'default', run: input => Effect.sync(() => (sent.push(input), {})) })]),
    })
    return Effect.gen(function* () {
      const kernel = yield* makeKernel([exposureBase, notificationRoutingPlugin({ channels: installationChannels }), stub])
      yield* kernel.invoke(notificationsSetPreference, { kind: 'runs.failed', channel: 'desktop', decision: 'muted' }).pipe(withInvocation(alice))
      const one = yield* kernel.invoke(notificationsSendTest, { kind: 'runs.failed' }).pipe(withInvocation(alice))
      assert.strictEqual(one.kind, 'runs.failed')
      assert.deepInclude(sent.at(-1), { title: 'Test notification: runs.failed' })
      assert.deepStrictEqual(sent.at(-1)?.route, { category: 'test', channels: ['inApp'], sound: null }, 'the muted row keeps only the inbox')
      assert.deepInclude(sent.at(-1)?.source, { kind: 'test' })
      yield* kernel.invoke(notificationsSendTest, {}).pipe(withInvocation(alice))
      assert.deepStrictEqual(sent.at(-1)?.route, { category: 'test', channels: ['inApp', 'desktop'], sound: null }, 'All follows every row')
    }).pipe(Effect.scoped, Effect.provide(database))
  })
})

/** `inbox.email.test` as the email plugin serves it, recorded: the router's Send test reaches the relay through it. */
const emailTestStub = defineOperation({
  id: 'inbox.email.test',
  kind: 'mutation',
  input: Schema.Struct({ kind: Schema.optionalKey(Schema.String) }),
  output: Schema.Struct({ to: Schema.String, state: Schema.String, reason: Schema.NullOr(Schema.String) }),
})

describe('Send test asks the router (M51)', () => {
  it.effect('a quiet window holds the test’s desktop notice as it would a real one, and says so', () => {
    const sent: Array<typeof sendStub.input.Type> = []
    const stub = definePlugin({
      id: 'send-stub',
      version: '1.0.0',
      operations: [sendStub],
      setup: Effect.succeed([contribute(sendStub).impl({ name: 'stub', strength: 'default', run: input => Effect.sync(() => (sent.push(input), {})) })]),
    })
    return Effect.gen(function* () {
      const kernel = yield* makeKernel([exposureBase, notificationRoutingPlugin({ channels: installationChannels }), stub])
      // The test clock reads Thursday 1970-01-01 00:00 UTC: inside this window, which no severity breaks.
      yield* kernel
        .invoke(notificationsSetQuietHours, {
          quiet: { zone: 'UTC', days: ['thursday'], start: '00:00', end: '23:00', breakthrough: false },
        })
        .pipe(withInvocation(alice))
      const test = yield* kernel.invoke(notificationsSendTest, {}).pipe(withInvocation(alice))
      assert.deepStrictEqual(sent.at(-1)?.route, { category: 'test', channels: ['inApp'], sound: null }, 'quiet hours hold the desktop notice')
      assert.deepStrictEqual(test.channels, ['in-app'])
      assert.deepStrictEqual(test.held, [{ channel: 'desktop', reason: 'quiet-hours' }])
    }).pipe(Effect.scoped, Effect.provide(database))
  })

  it.effect('a test from a paired browser is still answered by the router, for that person only', () => {
    const stub = definePlugin({
      id: 'send-stub',
      version: '1.0.0',
      operations: [sendStub],
      setup: Effect.succeed([contribute(sendStub).impl({ name: 'stub', strength: 'default', run: () => Effect.succeed({}) })]),
    })
    return Effect.gen(function* () {
      const kernel = yield* makeKernel([exposureBase, notificationRoutingPlugin({ channels: installationChannels }), stub])
      const test = yield* kernel
        .invoke(notificationsSendTest, {})
        .pipe(withInvocation(phone), Effect.provideService(CallerGrant, new Set([notificationsSendTest.id])))
      assert.deepStrictEqual(test.channels, ['in-app', 'desktop'])
    }).pipe(Effect.scoped, Effect.provide(database))
  })

  it.effect('email the router lets through is mailed by inbox.email.test; email left off is named, not mailed', () => {
    const mailed: Array<typeof emailTestStub.input.Type> = []
    const stub = definePlugin({
      id: 'send-stub',
      version: '1.0.0',
      operations: [sendStub, emailTestStub],
      setup: Effect.succeed([
        contribute(sendStub).impl({ name: 'stub', strength: 'default', run: () => Effect.succeed({}) }),
        contribute(emailTestStub).impl({
          name: 'stub',
          strength: 'default',
          run: input => Effect.sync(() => (mailed.push(input), { to: 'alice@example.test', state: 'sent', reason: null })),
        }),
      ]),
    })
    return Effect.gen(function* () {
      const kernel = yield* makeKernel([exposureBase, notificationRoutingPlugin({ channels: ['in-app', 'email'] }), stub])
      const off = yield* kernel.invoke(notificationsSendTest, { kind: 'runs.failed' }).pipe(withInvocation(alice))
      assert.deepStrictEqual(off.held, [{ channel: 'email', reason: 'default' }])
      assert.lengthOf(mailed, 0, 'email is opt-in: the test does not mail a person who never turned it on')
      yield* kernel.invoke(notificationsSetPreference, { kind: 'runs.failed', channel: 'email', decision: 'enabled' }).pipe(withInvocation(alice))
      const on = yield* kernel.invoke(notificationsSendTest, { kind: 'runs.failed' }).pipe(withInvocation(alice))
      assert.deepStrictEqual(on.channels, ['in-app', 'email'])
      assert.deepStrictEqual(mailed, [{ kind: 'runs.failed' }])
    }).pipe(Effect.scoped, Effect.provide(database))
  })

  it.effect('a test mail that could not go (no address) is a failed line in the CLI answer, in the words of its hint', () => {
    class EmailAddressMissing extends Schema.TaggedError<EmailAddressMissing>()('EmailAddressMissing', { participant: Schema.String, hint: Schema.String }) {}
    const refusingStub = defineOperation({ ...emailTestStub, error: EmailAddressMissing })
    const stub = definePlugin({
      id: 'send-stub',
      version: '1.0.0',
      operations: [sendStub, refusingStub],
      setup: Effect.succeed([
        contribute(sendStub).impl({ name: 'stub', strength: 'default', run: () => Effect.succeed({}) }),
        contribute(refusingStub).impl({
          name: 'stub',
          strength: 'default',
          run: () => Effect.fail(new EmailAddressMissing({ participant: 'alice', hint: 'Add your address under Settings › Notifications › Email.' })),
        }),
      ]),
    })
    return Effect.gen(function* () {
      const kernel = yield* makeKernel([exposureBase, notificationRoutingPlugin({ channels: ['in-app', 'email'] }), stub])
      yield* kernel.invoke(notificationsSetPreference, { kind: 'runs.failed', channel: 'email', decision: 'enabled' }).pipe(withInvocation(alice))
      const sent = yield* kernel.invoke(notificationsSendTest, { kind: 'runs.failed' }).pipe(withInvocation(alice))
      assert.strictEqual(sent.mail?.state, 'failed')
      const lines = (renderOutput({ spec: sendTestRender, output: sent, input: { kind: 'runs.failed' } })?.lines ?? []).map(line => line.text)
      assert.include(lines, 'mail to you (no address): failed: Add your address under Settings › Notifications › Email.')
    }).pipe(Effect.scoped, Effect.provide(database))
  })
})
