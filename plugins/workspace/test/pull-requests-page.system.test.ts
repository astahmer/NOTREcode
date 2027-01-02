import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { openSession, platform, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'
import { Clock, Effect, FileSystem, Path } from 'effect'
import { runChild } from '@notrecode/kernel-test/child'

/**
 * Pull requests in one tap on a phone (idea from #136): the bottom bar's PRs opens the page, which lists the project's
 * pull requests through this machine's `gh`, here a script that prints a file: no account, no network. It holds the served
 * path the page's own tests cannot: the bar, the setup step, the sign-in step, the rows and the draft that waits unsent.
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/workspace/artifacts/pull-requests/`.
 */
const artifacts = `${import.meta.dirname}/../artifacts`
const phone = (colorScheme: 'light' | 'dark', width = 390): Viewport => ({ name: `phone-${colorScheme}`, width, height: 844, colorScheme, touch: true })
const desktop = (colorScheme: 'light' | 'dark'): Viewport => ({ name: `desktop-${colorScheme}`, width: 1280, height: 800, colorScheme })

const slot = '#phone-nav [data-phone-nav-item]'
const place = '#phone-nav-pull-requests'
const row = (number: number) => `[data-pull-request="${number}"]`

const ready = (page: Page) => Effect.promise(() => page.locator('#thread-view [data-wb-root]:not([data-wb-loading])').waitFor())

/** Every place of the bar: a thumb's target, inside the screen, its word whole. */
const barFits = (page: Page, width: number) =>
  Effect.gen(function* () {
    const slots = yield* Effect.promise(() =>
      page.locator(slot).evaluateAll(all =>
        all.map(each => {
          const box = each.getBoundingClientRect()
          const cut = [each, ...each.querySelectorAll('*')].some(part => part.scrollWidth > part.clientWidth + 1 && part.clientWidth > 0)
          return { word: each.textContent.trim(), left: box.left, right: box.right, width: box.width, height: box.height, cut }
        }),
      ),
    )
    for (const each of slots)
      assert.isTrue(each.width >= 44 && each.height >= 44 && each.left >= 0 && each.right <= width && !each.cut, `${width} px: ${JSON.stringify(each)}`)

    return slots.map(each => each.word)
  })

/** A failure names its step once, and a command in it is drawn as code: no backtick reaches the reader. */
const saysOnce = (page: Page, selector: string, step: string) =>
  Effect.promise(() => page.locator(selector).innerText()).pipe(Effect.map(text => assert.isTrue(text.split(step).length === 2 && !text.includes('`'), text)))

describe('web: pull requests in one tap on a phone', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'PRs in the bar opens the list; a missing plugin and a missing sign-in name one step; a row starts a draft and sends nothing',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'pull-requests-page-' }))
          const project = path.join(home, 'dev', 'storefront')
          yield* fs.makeDirectory(project, { recursive: true })
          for (const args of [
            ['init', '-b', 'main'],
            [
              '-c',
              'user.name=Test',
              '-c',
              'user.email=test@notrecode.local',
              '-c',
              'commit.gpgsign=false',
              'commit',
              '--allow-empty',
              '--no-verify',
              '-m',
              'first',
            ],
            ['remote', 'add', 'origin', 'https://github.com/acme/storefront.git'],
          ]) {
            const run = yield* runChild({ command: 'git', args, cwd: project })
            assert.strictEqual(run.exitCode, 0, run.stderr)
          }

          const now = yield* Clock.currentTimeMillis
          const pull = (number: number, title: string, login: string, minutes: number, extra: Readonly<Record<string, string | boolean>> = {}) => ({
            number,
            title,
            url: `https://github.com/acme/storefront/pull/${number}`,
            state: 'OPEN',
            isDraft: false,
            author: { login },
            headRefName: `change-${number}`,
            reviewDecision: '',
            updatedAt: new Date(now - minutes * 60_000).toISOString(),
            ...extra,
          })
          const lists = {
            open: [
              pull(148, 'Keep the cart after a sign-in', 'mona', 12, { reviewDecision: 'REVIEW_REQUIRED' }),
              pull(146, 'Show the delivery date on the order page, with the time zone of the shop and not of the visitor', 'octocat', 95, {
                reviewDecision: 'APPROVED',
              }),
              pull(141, 'Checkout: one address form', 'hubot', 60 * 26, { reviewDecision: 'CHANGES_REQUESTED' }),
              pull(139, 'Try the new search index', 'mona', 60 * 50, { isDraft: true }),
              pull(132, 'Update the payment library', 'dependabot', 60 * 24 * 6),
            ],
            closed: [pull(130, 'Round prices the same way everywhere', 'octocat', 60 * 24 * 7, { state: 'MERGED' })],
          }
          for (const [state, rows] of Object.entries(lists)) yield* fs.writeFileString(path.join(home, `${state}.json`), JSON.stringify(rows))
          const signedIn = path.join(home, 'signed-in')
          const gh = path.join(home, 'gh')
          yield* fs.writeFileString(
            gh,
            `#!/bin/sh\n[ -f '${signedIn}' ] || { echo 'To get started with GitHub CLI, please run:  gh auth login' >&2; exit 4; }\ncase "$*" in *"--state closed"*) cat '${home}/closed.json' ;; *) cat '${home}/open.json' ;; esac\n`,
          )
          yield* fs.chmod(gh, 0o755)

          const session = yield* openSession('[]', { artifacts, env: { HOME: home }, devArgs: ['--project', project] })
          const shoot = (page: Page, name: string) => session.paths.shoot(page, `pull-requests/${name}.png`)

          // The GitHub pull requests plugin ships off: the page says so with its one step, and nothing else breaks.
          const first = yield* session.open(phone('light'))
          yield* ready(first)
          yield* Effect.promise(() => first.locator(place).tap())
          yield* seeVisible(first, '[data-pull-requests-setup]')
          yield* seeText(first, '[data-pull-requests-setup]', 'GitHub pull requests are off')
          yield* seeVisible(first, '[data-pull-requests-setup] [data-hint-action]')
          yield* saysOnce(first, '[data-pull-requests-setup]', 'Enable GitHub pull requests')
          yield* shoot(first, 'phone-light-plugin-off')

          // On, but gh has no login: one step, and Retry reads again once it is there.
          yield* session.invoke('config.set', { key: 'pull-requests-github.command', value: gh })
          yield* session.invoke('plugins.enable', { id: 'pull-requests-github' })
          const setup = first.locator('[data-pull-requests-setup]')
          yield* Effect.promise(() => setup.getByRole('button', { name: 'Retry' }).tap())
          yield* seeText(first, '[data-pull-requests-setup]', 'gh auth login')
          yield* seeText(first, '[data-pull-requests-setup]', 'acme/storefront')
          yield* saysOnce(first, '[data-pull-requests-setup]', 'gh auth login')
          assert.strictEqual(yield* Effect.promise(() => setup.locator('[data-copy-step]').getAttribute('data-copy-step')), 'gh auth login')
          assert.strictEqual(yield* Effect.promise(() => first.locator('[data-pull-requests-list]').count()), 0, 'no filter over no list')
          yield* shoot(first, 'phone-light-signed-out')
          yield* fs.writeFileString(signedIn, '')
          yield* Effect.promise(() => setup.getByRole('button', { name: 'Retry' }).tap())
          yield* seeVisible(first, row(148))
          assert.deepStrictEqual(yield* barFits(first, 390), ['Threads', 'Inbox', 'Projects', 'PRs', 'Search'])
          yield* shoot(first, 'phone-light')

          // Each row is two targets a thumb can press, and the link goes to the pull request.
          const targets = yield* Effect.promise(() =>
            first.locator('[data-pull-request] a, [data-pull-request] button').evaluateAll(all => all.map(each => each.getBoundingClientRect().toJSON())),
          )
          assert.lengthOf(targets, 10)
          for (const box of targets) assert.isTrue(box.width >= 44 && box.height >= 44 && box.right <= 390, JSON.stringify(box))
          assert.strictEqual(yield* Effect.promise(() => first.locator(`${row(148)} a`).getAttribute('href')), 'https://github.com/acme/storefront/pull/148')

          // One hand: the newest row is the lowest, the lists sit under it, and New covers none of it, in the bar or afloat.
          const reach = (height: number) =>
            Effect.promise(async () => {
              await first.setViewportSize({ width: 390, height })
              // Let the list's resize observer follow the newest row before reading the layout.
              await first.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
              return first.evaluate(() => {
                const box = (selector: string) => {
                  const { top, bottom, left, right } = document.querySelector(selector)?.getBoundingClientRect() ?? new DOMRect()
                  return { top, bottom, left, right }
                }
                const lists = [...document.querySelectorAll('[data-pull-requests-list], [data-pull-requests] [aria-label="Refresh"]')]
                return {
                  newest: box('[data-pull-request="148"]'),
                  next: box('[data-pull-request="146"]'),
                  lists: lists.map(each => {
                    const { top, bottom, right, height } = each.getBoundingClientRect()
                    return { top, bottom, right, height }
                  }),
                  fab: box('#phone-nav-new'),
                  nav: box('#phone-nav'),
                }
              })
            })
          const held = Effect.fnUntraced(function* (height: number, afloat: boolean) {
            const at = yield* reach(height)
            const seen = `${height}, afloat ${afloat}: ${JSON.stringify(at)}`
            assert.lengthOf(at.lists, 4, seen)
            assert.isTrue(at.next.bottom <= at.newest.top + 1, seen)
            assert.isTrue(at.newest.bottom <= at.fab.top, seen)
            assert.strictEqual(at.fab.bottom <= at.nav.top, afloat, seen)
            for (const each of at.lists)
              assert.isTrue(each.height >= 44 && each.top >= at.newest.bottom && each.bottom <= at.nav.top && (!afloat || each.right <= at.fab.left), seen)
          })
          yield* held(844, true)
          yield* Effect.promise(() => first.locator('[data-pull-request="146"] button').press('Tab'))
          assert.isTrue(yield* Effect.promise(() => first.locator('[data-pull-request="148"] a').evaluate(node => document.activeElement === node)))
          yield* session.invoke('config.set', { key: 'web.newestAtBottom', value: false })
          yield* seeVisible(first, '[data-pull-request="148"]:first-child')
          const topFirst = yield* reach(844)
          assert.isTrue(topFirst.newest.bottom <= topFirst.next.top + 1)
          yield* shoot(first, 'phone-newest-top')
          yield* session.invoke('config.unset', { key: 'web.newestAtBottom' })
          yield* seeVisible(first, '[data-pull-request="148"]:last-child')
          yield* held(480, true)
          yield* session.invoke('config.set', { key: 'web.phoneBar', value: { places: ['threads', 'pull-requests', 'search'] } })
          yield* seeVisible(first, '#phone-nav[data-phone-bar-set]')
          yield* held(844, true)
          yield* held(480, true)
          yield* shoot(first, 'phone-light-new-afloat')
          yield* session.invoke('config.set', { key: 'web.phoneBar', value: { places: ['threads', 'new', 'pull-requests', 'search'] } })
          yield* seeVisible(first, '#phone-nav-new[data-phone-nav-item]')
          yield* held(480, false)
          // A refresh replaces the oldest result with a new one. Exercise the reader on engines
          // without native scroll anchoring, then put the original results back for the next views.
          const reading = first.locator(row(141))
          const line = () => Effect.promise(() => reading.evaluate(node => node.getBoundingClientRect().top))
          const refresh = (rows: typeof lists.open, added: number) =>
            Effect.gen(function* () {
              yield* fs.writeFileString(path.join(home, 'open.json'), JSON.stringify(rows))
              yield* Effect.promise(() => first.locator('[data-pull-requests] [aria-label="Refresh"]').press('Enter'))
              yield* seeVisible(first, row(added))
            })
          yield* Effect.promise(() =>
            first.locator('[data-pull-requests] [data-rows]').evaluate(async box => {
              box.style.overflowAnchor = 'none'
              box.scrollTop -= 36
              await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
            }),
          )
          const before = yield* line()
          yield* refresh([pull(150, 'Check the delivery address', 'mona', 1), ...lists.open.slice(0, -1)], 150)
          assert.closeTo(yield* line(), before, 1, 'an arrival keeps the row being read still')
          yield* held(844, false)
          // The forge keeps a list for 30 seconds. Restore the fixture before the setting change
          // replaces this generation, so the next open reads the original list.
          yield* fs.writeFileString(path.join(home, 'open.json'), JSON.stringify(lists.open))
          yield* session.invoke('config.unset', { key: 'web.phoneBar' })
          yield* Effect.promise(() => first.locator('#phone-nav[data-phone-bar-set]').waitFor({ state: 'detached' }))
          yield* Effect.promise(() => first.locator('[data-pull-requests] [aria-label="Refresh"]').press('Enter'))
          yield* seeVisible(first, row(132))
          yield* Effect.promise(() => first.setViewportSize({ width: 390, height: 844 }))

          // What waits for a review, then the closed ones, one tap away each.
          yield* Effect.promise(() => first.locator('[data-pull-requests-list="review"]').tap())
          yield* Effect.promise(() => first.locator(row(146)).waitFor({ state: 'detached' }))
          assert.strictEqual(yield* Effect.promise(() => first.locator('[data-pull-request]').count()), 2)
          yield* Effect.promise(() => first.locator('[data-pull-requests-list="closed"]').tap())
          yield* seeText(first, row(130), 'Merged')

          // The draft names the number and the link, waits in the message box, and no thread starts.
          yield* Effect.promise(async () => {
            await first.locator('[data-pull-requests-list="open"]').tap()
            await first.locator(`${row(146)} [data-draft]`).tap()
          })
          const draft = yield* Effect.promise(() =>
            first.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('#message-draft')?.value || false).then(at => at.jsonValue()),
          )
          assert.strictEqual(draft, 'Review pull request #146: https://github.com/acme/storefront/pull/146')
          assert.strictEqual(yield* Effect.promise(() => first.locator('[data-thread-empty="true"]').count()), 1, 'no thread starts')
          yield* shoot(first, 'phone-light-draft')
          yield* Effect.promise(() => first.close())

          const dark = yield* session.open(phone('dark'))
          yield* ready(dark)
          yield* Effect.promise(() => dark.locator(place).tap())
          yield* seeVisible(dark, row(148))
          yield* shoot(dark, 'phone-dark')
          yield* Effect.promise(() => dark.close())

          // The narrowest phone we hold: the five places fit, and six do once a person adds Usage in Settings › Page regions.
          const narrow = yield* session.open(phone('light', 360))
          yield* ready(narrow)
          yield* Effect.promise(() => narrow.locator(place).tap())
          yield* seeVisible(narrow, row(148))
          assert.lengthOf(yield* barFits(narrow, 360), 5)
          yield* shoot(narrow, 'phone-360-light')
          // A pull request older than a week shows its date, the longest with its year: it stays clear of Review.
          const longest = yield* Effect.promise(() =>
            narrow.locator(row(141)).evaluate(each => {
              const age = each.querySelector('[data-age]')
              const button = each.querySelector('[data-draft]')
              if (age === null || button === null) return null
              age.lastChild?.replaceWith('Dec 17, 2025')
              return { text: age.textContent, age: age.getBoundingClientRect().right, button: button.getBoundingClientRect().left }
            }),
          )
          assert.isTrue(longest !== null && longest.text.endsWith('Dec 17, 2025') && longest.age <= longest.button, JSON.stringify(longest))
          // Usage, out of the bar, is one tile of Search: a full target, on screen without scrolling.
          yield* Effect.promise(() => narrow.locator('#phone-nav-search').tap())
          yield* seeVisible(narrow, '#search-screen')
          const usage = yield* Effect.promise(() => narrow.locator('#search-screen [data-wb-tile]:visible', { hasText: 'Usage' }).first().boundingBox())
          assert.isTrue(usage !== null && usage.height >= 44 && usage.y >= 0 && usage.y + usage.height <= 844, JSON.stringify(usage))
          yield* Effect.promise(() => narrow.close())
          yield* session.invoke('config.set', { key: 'web.regions', value: { 'shell.phone-bar': { shown: ['usage'] } } })
          const added = yield* session.open(phone('light', 360))
          yield* ready(added)
          yield* Effect.promise(() => added.locator(place).tap())
          yield* seeVisible(added, row(148))
          assert.deepStrictEqual(yield* barFits(added, 360), ['Threads', 'Inbox', 'Projects', 'PRs', 'Usage', 'Search'])
          yield* shoot(added, 'phone-360-light-usage-added')
          // And the new place itself hides the same way.
          yield* session.invoke('config.set', { key: 'web.regions', value: { 'shell.phone-bar': { hidden: ['pull-requests'] } } })
          yield* Effect.promise(() => added.locator(place).waitFor({ state: 'detached' }))
          yield* Effect.promise(() => added.setViewportSize({ width: 390, height: 844 }))
          yield* shoot(added, 'phone-light-before')
          yield* Effect.promise(() => added.close())
          const four = yield* session.openAt(phone('dark'), '/?view=pull-requests')
          yield* seeVisible(four, row(148))
          assert.deepStrictEqual(yield* barFits(four, 390), ['Threads', 'Inbox', 'Projects', 'Search'])
          yield* shoot(four, 'phone-dark-before')
          yield* Effect.promise(() => four.close())

          for (const scheme of ['light', 'dark'] as const) {
            const wide = yield* session.openAt(desktop(scheme), '/?view=pull-requests')
            yield* seeVisible(wide, row(148))
            assert.strictEqual(yield* Effect.promise(() => wide.locator('#phone-nav:visible').count()), 0, 'a wide page draws no bar')
            yield* shoot(wide, `desktop-${scheme}`)
            yield* Effect.promise(() => wide.close())
          }
          assert.deepStrictEqual(session.pageErrors, [])
        }).pipe(Effect.scoped),
      // One session through every state of the page, with eleven pictures.
      { timeout: 180_000 },
    )
  })
})
