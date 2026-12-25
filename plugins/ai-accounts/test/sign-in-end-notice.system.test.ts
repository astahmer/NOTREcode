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

    it.effect(
      'in the bell, Mark read and Archive cover no word of a notice and leave the row’s height alone, under the pointer and on the keyboard',
      () =>
        Effect.gen(function* () {
          const root = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: 'notrecode-sign-in-bell-' })
          const now = yield* Clock.currentTimeMillis
          const ending = { loggedIn: true, loginExpiresAt: new Date(now + 2 * day).toISOString() }
          const bin = yield* fixtureClis({ root, home: root, profiles: { 'claude-home': ending, 'claude-team': ending } })
          const { open, paths, pageErrors, invoke } = yield* openSession('[]', { artifacts, env: { PATH: `${bin}:${process.env.PATH ?? ''}` } })
          yield* invoke('config.set', { key: 'ai-accounts.timeZone', value: 'Europe/Paris' })
          yield* invoke('config.set', { key: 'ai-accounts.signInEndCheckMs', value: 250 })
          for (const [id, displayName] of [
            ['claude-home', 'Claude Home'],
            ['claude-team', 'Claude Max shared by the research team'],
          ]) {
            yield* invoke('accounts.add', { id, kind: 'claude', displayName })
            yield* invoke('accounts.status', { account: id })
          }
          // Two notices with no step, so no button line: their words fill the row.
          const participant = { id: 'web-dev', kind: 'human', installation: null }
          for (const [title, body] of [
            ['Backup finished', 'All 214 files are safe.'],
            [
              'The nightly backup of the photo library took two hours longer than planned',
              'It copied 214 files. The next one starts tonight at 02:00, after the cleanup.',
            ],
          ])
            yield* invoke('notifications.send', { participant, title, body })

          const page = yield* open(desktop)
          yield* Effect.promise(() => page.locator('[data-rail-foot] #open-notifications').click())
          yield* Effect.promise(() => page.locator('[data-inbox-popover] [data-inbox-filter="agents"]').click())
          for (const words of ['Claude Home will be signed out by', 'research team will be signed out by', 'Backup finished', 'The nightly backup'])
            yield* seeText(page, '[data-inbox-popover]', words)

          const rows = page.locator('[data-inbox-popover] .group:has([data-inbox-row])')
          const count = yield* Effect.promise(() => rows.count())
          assert.strictEqual(count, 4)
          const heights = () => rows.evaluateAll(all => all.map(row => row.getBoundingClientRect().height))
          yield* Effect.promise(() => page.mouse.move(900, 20))
          const atRest = yield* Effect.promise(heights)
          /** The lines of the title and the body under the shown buttons, whether the title is cut, and the rows' heights. */
          const look = (index: number) =>
            Effect.promise(async () => {
              const archive = rows.nth(index).locator('[data-inbox-archive]')
              await page.waitForFunction(button => getComputedStyle(button!.parentElement!).opacity === '1', await archive.elementHandle())
              const words = await archive.evaluate(button => {
                const box = button.parentElement!.getBoundingClientRect()
                const title = button.closest('.group')!.querySelector('[data-unread]')!
                const lines = [title, title.nextElementSibling!].flatMap(element => {
                  const seen = element.getBoundingClientRect()
                  const range = document.createRange()
                  range.selectNodeContents(element)
                  return [...range.getClientRects()].filter(line => line.top < seen.bottom - 1).map(line => ({ line, right: Math.min(line.right, seen.right) }))
                })
                return {
                  covered: lines.filter(({ line, right }) => line.left < box.right && right > box.left && line.top < box.bottom && line.bottom > box.top)
                    .length,
                  titleCut: title.scrollHeight > title.clientHeight + 1 || title.scrollWidth > title.clientWidth + 1,
                }
              })
              return { ...words, heights: await heights() }
            })
          const clear = { covered: 0, titleCut: false, heights: atRest }
          for (let index = 0; index < count; index += 1) {
            yield* Effect.promise(() => rows.nth(index).hover())
            assert.deepStrictEqual(yield* look(index), clear, `the pointer on row ${index}`)
            const title = yield* Effect.promise(() => rows.nth(index).locator('[data-unread]').textContent())
            if (title?.includes('research team') === true) yield* paths.shoot(page, 'sign-in-end-notice/bell-hover-step-desktop.png')
            if (title?.startsWith('The nightly') === true) yield* paths.shoot(page, 'sign-in-end-notice/bell-hover-plain-desktop.png')
          }
          yield* Effect.promise(() => page.mouse.move(900, 20))
          for (let index = 0; index < count; index += 1) {
            yield* Effect.promise(() => rows.nth(index).locator('[data-inbox-archive]').focus())
            assert.deepStrictEqual(yield* look(index), clear, `the keyboard on row ${index}`)
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // One served session, one page and two CLI starts.
      60_000,
    )
  })
})
