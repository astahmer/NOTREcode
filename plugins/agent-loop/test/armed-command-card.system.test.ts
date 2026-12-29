import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem } from 'effect'
import { fill, liveTimeout, openSession, platform, press, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * The approval of a command an agent wants to run again and again (`wake.me` on a poll): the card in the thread and the
 * row in the inbox both show the command to its end before a person says yes, at 1280 and 390 px.
 *
 * `NOTRECODE_SCREENSHOTS=1` writes `artifacts/armed-command/{desktop,phone}-*.png`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

/** Longer than 160 characters, and what it does last matters most. */
const command =
  "gh run list --repo acme/storefront --workflow nightly-checks.yml --branch main --limit 1 --json databaseId,status,conclusion,updatedAt --jq '.[0].conclusion' && ./scripts/restart-staging.sh --now"

const script = JSON.stringify(
  viewports.flatMap(viewport => [
    { match: `Watch the nightly run on ${viewport.name}`, toolCalls: [{ name: 'wake_me', params: { on: 'poll', target: command, every: '5m' } }] },
    { match: `Watch the nightly run on ${viewport.name}`, text: ['I will wake when it changes.'] },
  ]),
)

type Page = Parameters<typeof seeText>[0]

/** Every character of the command is inside the window and inside each box around it, so a person can read it all. */
const readsWhole = (page: Page, selector: string) =>
  Effect.promise(() =>
    page
      .locator(selector)
      .first()
      .evaluate((root, wanted) => {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
        for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
          const at = (node.textContent ?? '').indexOf(wanted)
          if (at === -1) continue
          const range = document.createRange()
          range.setStart(node, at)
          range.setEnd(node, at + wanted.length)
          const text = range.getBoundingClientRect()
          if (text.left < 0 || text.right > window.innerWidth || text.top < 0 || text.bottom > window.innerHeight) return 'outside the window'
          for (let box = node.parentElement; box !== null; box = box.parentElement) {
            const around = box.getBoundingClientRect()
            const cuts = getComputedStyle(box).overflow !== 'visible'
            if (cuts && (text.bottom > around.bottom + 1 || text.top < around.top - 1 || text.right > around.right + 1))
              return `cut by ${box.id || box.className}`
          }

          return 'whole'
        }

        return 'absent'
      }, command),
  )

/** How often the card quotes the command, by the words it starts with. */
const timesSaid = (page: Page, selector: string) =>
  Effect.promise(() => page.locator(selector).evaluate((root, start) => (root.textContent ?? '').split(start).length - 1, command.slice(0, 40)))

describe('web: the approval of a command that runs again and again', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the card and the inbox show a long command to its end',
      () =>
        Effect.gen(function* () {
          // A command needs a folder to run in, as the shell tool does.
          const project = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: 'notrecode-armed-' })
          const { open, paths, pageErrors, invoke } = yield* openSession(script, {
            devArgs: ['--project', project],
            artifacts: new URL('../artifacts', import.meta.url).pathname,
          })
          yield* invoke('config.set', { key: 'approvals.mode', value: 'ask' })
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* fill(page, '#message-draft', `Watch the nightly run on ${viewport.name}`)
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#approval', 'again and again, every 5m')
            yield* seeVisible(page, '#approve')
            yield* Effect.promise(() => page.locator('#approval-preview').scrollIntoViewIfNeeded())
            yield* paths.shoot(page, `armed-command/${viewport.name}-01-card.png`)
            assert.strictEqual(yield* readsWhole(page, '#approval-preview'), 'whole', `${viewport.name}: the call's own arguments`)
            // The body scrolls independently so the answers stay in reach. Read the sentence after the arguments.
            yield* Effect.promise(() => page.locator('#approval-reason').scrollIntoViewIfNeeded())
            assert.strictEqual(yield* readsWhole(page, '#approval-reason'), 'whole', `${viewport.name}: the sentence`)
            assert.strictEqual(yield* timesSaid(page, '#approval'), 2, `${viewport.name}: the arguments and the sentence, no third time`)
            yield* Effect.promise(() => page.locator('#approve').scrollIntoViewIfNeeded())
            yield* paths.shoot(page, `armed-command/${viewport.name}-01-card-answers.png`)

            if (viewport.name === 'phone') {
              // Put the caret down first, as a tap elsewhere does.
              yield* Effect.promise(() => page.locator('#message-draft').blur())
              yield* Effect.promise(() => page.locator('#phone-nav-inbox').click())
            } else {
              yield* Effect.promise(() => page.locator('[data-rail-foot] #open-notifications').click())
              yield* Effect.promise(() => page.locator('[data-inbox-popover] [data-inbox-open-tab]').click())
            }
            yield* seeVisible(page, '#notification-inbox', 30_000)
            yield* Effect.promise(() => page.locator('#notification-inbox [data-inbox-view="needs-action"]').click())
            yield* seeText(page, '#notification-inbox', 'again and again, every 5m')
            yield* paths.shoot(page, `armed-command/${viewport.name}-02-inbox.png`)
            yield* Effect.promise(() => page.locator('#notification-inbox [data-part="expand"]').first().click())
            assert.strictEqual(yield* readsWhole(page, '#notification-inbox'), 'whole', `${viewport.name}: the inbox row, opened`)
            yield* paths.shoot(page, `armed-command/${viewport.name}-03-inbox-open.png`)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Two pages, each with a scripted turn that parks on its approval.
      liveTimeout * 2,
    )
  })
})
