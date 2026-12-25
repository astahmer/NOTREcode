import { assert, describe, it } from '@effect/vitest'
import { fixtureClis } from '@notrecode/cli-testing/fixture-clis'
import { Clock, Effect, FileSystem } from 'effect'
import { openSession, openSettings, platform, seeAttached, seeText, settingsTab, type Viewport } from '@notrecode/web-plugin/testing'

const artifacts = new URL('../artifacts', import.meta.url).pathname

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const day = 86_400_000

describe('Settings › Accounts: when a sign-in ends', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the closed card names a near end, and the details name a far one or say it is unknown',
      () =>
        Effect.gen(function* () {
          const root = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: 'notrecode-sign-in-end-' })
          const now = yield* Clock.currentTimeMillis
          const clis = yield* fixtureClis({
            root,
            home: root,
            profiles: {
              'claude-home': { loggedIn: true, loginExpiresAt: new Date(now + 2 * day).toISOString() },
              'claude-work': { loggedIn: true, loginExpiresAt: new Date(now + 24 * day).toISOString() },
              'codex-team': { loggedIn: true },
            },
          })
          const { open, paths, pageErrors, invoke } = yield* openSession('[]', { artifacts, env: { PATH: `${clis}:${process.env.PATH ?? ''}` } })
          yield* invoke('accounts.add', { id: 'claude-home', kind: 'claude', displayName: 'Claude Home' })
          yield* invoke('accounts.add', { id: 'claude-work', kind: 'claude', displayName: 'Claude Work' })
          yield* invoke('accounts.add', { id: 'codex-team', kind: 'codex', displayName: 'Codex Team' })
          for (const account of ['claude-home', 'claude-work', 'codex-team']) yield* invoke('accounts.status', { account })

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* openSettings(page, viewport)
            yield* settingsTab(page, 'Accounts')
            yield* seeAttached(page, '#accounts [data-account-card="codex-team"]')
            // The first look reads each account's usage; the card is drawn whole once its bars are there.
            for (const account of ['claude-home', 'claude-work']) yield* seeText(page, `#accounts [data-account-card="${account}"]`, '100% left')
            yield* paths.shoot(page, `sign-in-end/closed-${viewport.name}.png`)
            yield* seeText(page, '#accounts [data-account-card="claude-home"]', 'This sign-in may end any time now')
            const notes = yield* Effect.promise(() => page.locator('#accounts [data-sign-in-ends]').count())
            assert.strictEqual(notes, 1, 'a far or an unknown end stays off the closed cards')
            yield* Effect.promise(() => page.locator('#accounts-details-claude-work').click())
            yield* Effect.promise(() => page.locator('#accounts-details-codex-team').click())
            yield* seeText(page, '#accounts [data-account-details="claude-work"]', 'Sign in again before')
            yield* seeText(page, '#accounts [data-account-details="codex-team"]', 'When this sign-in ends: unknown')
            yield* paths.shoot(page, `sign-in-end/details-${viewport.name}.png`)
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // One served session and two pages.
      120_000,
    )
  })
})
