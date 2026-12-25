import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { inboxList } from '@notrecode/inbox/contracts'
import { makeInboxPlugin } from '@notrecode/inbox'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { runsPlugin } from '@notrecode/runs'
import { migrate } from '@notrecode/storage'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { Clock, Effect, FileSystem, Layer, Path, PubSub, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import type { Account, AccountChange, AuthStatus } from '../src/contracts.ts'
import { AiAccountsOptions } from '../src/options.ts'
import { signInEndKind, signInEndNotices, signInEndNotificationKinds } from '../src/sign-in-end-notice.ts'
import { makeStore, migrations } from '../src/store.ts'

/**
 * The notice before a sign-in ends, over the real account store and the real inbox center: the readings are what a status
 * check stores, and the clock is the test's. The accounts plugin itself is not booted: the notice needs only its store.
 */

const owner = { id: 'owner', kind: 'human' } as const
const day = 86_400_000
/** Sunday 27 December 2026, 02:25 in Paris: the day before in New York. */
const endsAt = Date.UTC(2026, 11, 27, 1, 25)

const account = (id: string, displayName: string): Account => ({
  id,
  kind: 'claude',
  displayName,
  host: 'local',
  profileDir: `/profiles/${id}`,
  secret: null,
  provider: null,
  enabled: true,
  priority: 0,
  labels: [],
  allowExtraUsage: false,
  createdAt: 0,
})

const signedIn = (id: string, ends: number | null): AuthStatus => ({
  account: id,
  state: 'authenticated',
  method: 'claude.ai',
  detail: 'signed in',
  signInEndsAt: ends,
  checkedAt: 0,
})
const signedOut = (id: string): AuthStatus => ({ account: id, state: 'unauthenticated', method: null, detail: 'signed out', checkedAt: 0 })
const unanswered = (id: string): AuthStatus => ({ account: id, state: 'unknown', method: null, detail: 'the CLI did not answer', checkedAt: 0 })

const setup = (timeZone = 'Europe/Paris') =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-sign-in-end-' })
    const services = yield* Layer.build(Layer.mergeAll(NodeServices.layer, SqlitePlatform.node({ filename: path.join(root, 'inbox.db') })))
    const kernel = yield* makeKernelWithBus([
      threadsPlugin,
      runsPlugin(),
      makeInboxPlugin({ notificationOwner: owner, notificationKinds: signInEndNotificationKinds }),
    ]).pipe(Effect.provideContext(services))
    const store = yield* Effect.gen(function* () {
      yield* migrate({ plugin: 'ai-accounts', migrations })

      return makeStore({ sql: yield* SqlClient.SqlClient, changed: yield* PubSub.unbounded<AccountChange>() })
    }).pipe(Effect.provideContext(services))
    // The look has a clock of its own: the booted plugins repeat by the hour, and a jump to 2026 would run them all.
    const clock = yield* TestClock.make()
    const pass = signInEndNotices({ store, timeZone }).pipe(Effect.provideService(Kernel, kernel), Effect.provideService(Clock.Clock, clock))
    const rows = kernel.invoke(inboxList, { status: 'all' as const }).pipe(
      withInvocation({ participant: owner, scope: {}, correlationId: 'sign-in-end' }),
      Effect.map(listed => listed.items.filter(item => item.notification?.kind === signInEndKind.id)),
    )

    return { store, look: (at: number) => clock.setTime(at).pipe(Effect.andThen(pass), Effect.andThen(rows)) }
  })

describe('the notice before a sign-in ends', () => {
  it.effect('comes seven and four days before and once it ended, in one row, and closes when the account is signed in again', () =>
    Effect.gen(function* () {
      const { store, look } = yield* setup()
      yield* store.insert({ account: account('claude-home', 'Claude Home'), profileOwned: true })
      yield* store.saveAuth(signedIn('claude-home', endsAt))
      yield* store.touch('claude-home', endsAt - 8 * day)
      assert.deepStrictEqual(yield* look(endsAt - 7 * day - 1), [])

      const first = yield* look(endsAt - 7 * day)
      assert.lengthOf(first, 1)
      assert.strictEqual(first[0]?.title, 'Sign in to Claude Home again before Thursday 24 December')
      assert.strictEqual(first[0]?.body, 'Sign-in ends by Sun 27 Dec, 02:25, and may end from Thu 24 Dec. Sign in again in Settings › Accounts.')
      assert.deepInclude(first[0]?.answers?.[0], { label: 'Sign in…', command: 'page.settings.section', input: { section: 'plugin:ai-accounts.accounts' } })

      assert.deepStrictEqual([first[0]?.look, first[0]?.notification?.urgency], [{ icon: 'key', label: 'Sign-in' }, 'warning'])

      const second = yield* look(endsAt - 4 * day)
      assert.deepStrictEqual(
        second.map(row => [row.id, row.title]),
        [[first[0]?.id, 'Sign in to Claude Home again']],
      )
      // The next look, and the ones after the day passed with no check since, say nothing new.
      const before = second[0]?.updatedAt
      assert.deepStrictEqual(
        (yield* look(endsAt + day)).map(row => [row.title, row.updatedAt]),
        [['Sign in to Claude Home again', before]],
      )

      yield* store.saveAuth(signedOut('claude-home'))
      const ended = yield* look(endsAt + 2 * day)
      assert.deepStrictEqual(
        ended.map(row => [row.id, row.title, row.resolvedAt]),
        [[first[0]?.id, 'Claude Home is signed out', null]],
      )
      assert.strictEqual(ended[0]?.notification?.urgency, 'danger')
      assert.include(ended[0]?.body, 'No other Claude account can take its work now.')

      yield* store.saveAuth(signedIn('claude-home', endsAt + 30 * day))
      const closed = yield* look(endsAt + 3 * day)
      assert.lengthOf(closed, 1)
      assert.isNotNull(closed[0]?.resolvedAt)

      // The next sign-in's own end opens it again.
      const next = yield* look(endsAt + 26 * day)
      assert.isTrue(next.some(row => row.resolvedAt === null && row.title === 'Sign in to Claude Home again'))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('a check that failed neither raises nor closes it', () =>
    Effect.gen(function* () {
      const { store, look } = yield* setup()
      yield* store.insert({ account: account('claude-home', 'Claude Home'), profileOwned: true })
      yield* store.touch('claude-home', endsAt - 8 * day)
      yield* store.saveAuth(unanswered('claude-home'))
      assert.deepStrictEqual(yield* look(endsAt - 6 * day), [])
      yield* store.saveAuth(signedIn('claude-home', endsAt))
      assert.lengthOf(yield* look(endsAt - 5 * day), 1)
      yield* store.saveAuth(unanswered('claude-home'))
      assert.isNull((yield* look(endsAt - 5 * day + 1))[0]?.resolvedAt)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('an account idle for two weeks gets the second notice only, and one with no date or never used gets none', () =>
    Effect.gen(function* () {
      const { store, look } = yield* setup()
      for (const [id, name] of [
        ['claude-idle', 'Claude Idle'],
        ['claude-undated', 'Claude Undated'],
        ['claude-new', 'Claude New'],
      ] as const)
        yield* store.insert({ account: account(id, name), profileOwned: true })
      yield* store.touch('claude-idle', endsAt - 30 * day)
      yield* store.touch('claude-undated', endsAt - 6 * day)
      yield* store.saveAuth(signedIn('claude-idle', endsAt))
      yield* store.saveAuth(signedIn('claude-undated', null))
      yield* store.saveAuth(signedOut('claude-new'))
      assert.deepStrictEqual(yield* look(endsAt - 6 * day), [])
      assert.deepStrictEqual(
        (yield* look(endsAt - 2 * day)).map(row => [row.title, row.body]),
        [['Sign in to Claude Idle again', 'Sign-in ends by Sun 27 Dec, 02:25, and may end any time now. Sign in again in Settings › Accounts.']],
      )
      // With no date the end itself is the first notice, and it names who carries on.
      yield* store.saveAuth(signedOut('claude-undated'))
      const ended = (yield* look(endsAt - 2 * day + 1)).find(row => row.title === 'Claude Undated is signed out')
      assert.include(ended?.body, 'Your other Claude accounts take its work until then.')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('writes the days in the time zone it is given, and the setting refuses a name that is none', () =>
    Effect.gen(function* () {
      const { store, look } = yield* setup('America/New_York')
      yield* store.insert({ account: account('claude-home', 'Claude Home'), profileOwned: true })
      yield* store.saveAuth(signedIn('claude-home', endsAt))
      assert.include((yield* look(endsAt - 4 * day))[0]?.body, 'Sign-in ends by Sat 26 Dec, 20:25')
      const refused = yield* Effect.flip(Schema.decodeUnknownEffect(AiAccountsOptions)({ timeZone: 'Paris' }))
      assert.include(String(refused), 'use a name like Europe/Paris')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
