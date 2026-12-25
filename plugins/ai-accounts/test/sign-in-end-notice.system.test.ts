import { assert, describe, it } from '@effect/vitest'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { fixtureClis, type FixtureProfiles } from '@notrecode/cli-testing/fixture-clis'
import { Clock, Context, Effect, FileSystem, Layer, Path, PubSub } from 'effect'
import { SqlClient } from 'effect/sql'
import { openSession, platform, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'
import type { AccountChange } from '../src/contracts.ts'
import { makeStore } from '../src/store.ts'

const artifacts = new URL('../artifacts', import.meta.url).pathname

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800, colorScheme: 'light' }
const phone: Viewport = { name: 'phone', width: 390, height: 844, colorScheme: 'light', touch: true }

const day = 86_400_000

/** Records that an account did work, in the session's own scratch database: only an agent's turn does it otherwise. */
const used = Effect.fn('account used')(function* (home: string, account: string, at: number) {
  const filename = (yield* Path.Path).join(home, 'data', 'notrecode.sqlite')
  const sql = Context.get(yield* Layer.build(SqlitePlatform.open({ filename })), SqlClient.SqlClient)
  yield* makeStore({ sql, changed: yield* PubSub.unbounded<AccountChange>() }).touch(account, at)
})

describe('Notifications: a sign-in that ends', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'one row per account says by when it will be signed out or that it is signed out, and its button opens Settings › Accounts',
      () =>
        Effect.gen(function* () {
          const root = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: 'notrecode-sign-in-notice-' })
          const now = yield* Clock.currentTimeMillis
          const clis = (profiles: FixtureProfiles) => fixtureClis({ root, home: root, profiles })
          const home = { loggedIn: true, loginExpiresAt: new Date(now + 2 * day).toISOString() }
          const bin = yield* clis({ 'claude-home': home, 'claude-work': { loggedIn: true } })
          const {
            open,
            paths,
            pageErrors,
            home: sessionHome,
            invoke,
          } = yield* openSession('[]', { artifacts, env: { PATH: `${bin}:${process.env.PATH ?? ''}` } })
          yield* invoke('config.set', { key: 'ai-accounts.timeZone', value: 'Europe/Paris' })
          yield* invoke('config.set', { key: 'ai-accounts.signInEndCheckMs', value: 250 })
          yield* invoke('accounts.add', { id: 'claude-work', kind: 'claude', displayName: 'Claude Work' })
          yield* invoke('accounts.status', { account: 'claude-work' })
          // The account did work, then its CLI signed it out.
          yield* used(sessionHome, 'claude-work', now)
          yield* invoke('accounts.add', { id: 'claude-home', kind: 'claude', displayName: 'Claude Home' })
          yield* clis({ 'claude-home': home, 'claude-work': { loggedIn: false } })
          for (const account of ['claude-home', 'claude-work']) yield* invoke('accounts.status', { account })

          const page = yield* open(desktop)
          yield* Effect.promise(() => page.locator('[data-rail-foot] #open-notifications').click())
          yield* Effect.promise(() => page.locator('[data-inbox-popover] [data-inbox-filter="agents"]').click())
          yield* seeText(page, '[data-inbox-popover]', 'Claude Home will be signed out by')
          yield* seeText(page, '[data-inbox-popover]', 'Claude Work is signed out')
          yield* paths.shoot(page, 'sign-in-end-notice/bell-desktop.png')
          const steps = page.locator('[data-inbox-popover] [data-inbox-step]')
          assert.strictEqual(yield* Effect.promise(() => steps.count()), 2, 'the bell offers each row’s step too')
          yield* Effect.promise(() => page.locator('[data-inbox-popover] [data-inbox-open-tab]').click())
          yield* seeVisible(page, '#notification-inbox', 30_000)

          const small = yield* open(phone)
          yield* Effect.promise(() => small.locator('#phone-nav-inbox').click())
          for (const [view, name] of [
            [page, desktop.name],
            [small, phone.name],
          ] as const) {
            yield* Effect.promise(() => view.locator('#notification-inbox [data-inbox-view="agents"]').click())
            yield* seeText(view, '#notification-inbox', 'It still works, but could stop sooner.', 30_000)
            yield* seeText(view, '#notification-inbox', 'Claude Work is signed out')
            const buttons = view.locator('#notification-inbox [data-answer="Sign in…"]')
            assert.strictEqual(yield* Effect.promise(() => buttons.count()), 2, 'each account has one row with one button')
            yield* paths.shoot(view, `sign-in-end-notice/page-${name}.png`)
            yield* Effect.promise(() => buttons.first().click())
            yield* seeVisible(view, '#accounts [data-account-card="claude-home"]', 30_000)
            // The account that is still signed in offers the sign-in too: the notice's step is never missing there.
            yield* seeText(view, '#accounts-details-claude-home', 'Sign in')
            yield* seeText(view, '#accounts [data-account-card="claude-home"] [data-health="ending"]', 'Sign-in ending')
            yield* paths.shoot(view, `sign-in-end-notice/settings-${name}.png`)
          }
          // The bell's button takes the same step; the page's one already read its row, so this is the other account's.
          yield* Effect.promise(() => page.getByRole('button', { name: 'Close settings' }).click())
          yield* Effect.promise(() => page.locator('[data-rail-foot] #open-notifications').click())
          yield* Effect.promise(() => steps.last().click())
          yield* seeVisible(page, '#accounts [data-account-card="claude-home"]', 30_000)
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // One served session, two pages and a handful of CLI starts.
      120_000,
    )
  })
})
