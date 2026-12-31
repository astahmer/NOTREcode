import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, Schema } from 'effect'
import {
  openRowMenu,
  openSession,
  openStatus,
  openThreads,
  platform,
  seeAttached,
  seeGone,
  seeText,
  seeVisible,
  type Viewport,
} from '@notrecode/web-plugin/testing'

/**
 * Archiving a thread turns its wakes off and restoring it offers them back, on the real page with the real server: the
 * archive's toast says how many went off, and once the thread is restored the line above its composer offers them, each
 * alone or all together. Nothing comes back by itself.
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/triggers/artifacts/archived-wakes/*.webp`.
 */
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

const Created = Schema.Struct({ id: Schema.String })
const Listed = Schema.Array(Schema.Struct({ enabled: Schema.Boolean }))

const menuItem = (page: Page, name: string) => page.getByRole('menuitem', { name, exact: true })

const door = (page: Page) =>
  Effect.gen(function* () {
    const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
    const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))
    assert.isNotNull(server, 'the page carries its transport URL')
    assert.isNotNull(token, 'the page carries its token')

    return (operation: string, input: Schema.Json) => invokeOperation({ server, token, operation, input })
  })

describe('web: the wakes of an archived thread', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'are off while it is archived, and are offered back once it is restored',
      () =>
        Effect.gen(function* () {
          const { open, paths, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Done.'] }]), {
            artifacts: new URL('../artifacts', import.meta.url).pathname,
            devArgs: ['--token', 'web-test-owner'],
            env: { NOTRECODE_WEB_OWNER: '1' },
          })
          for (const viewport of [desktop, phone]) {
            const page = yield* open(viewport)
            yield* seeAttached(page, '#connection[data-status="connected"]')
            const call = yield* door(page)
            const thread = Schema.decodeUnknownSync(Schema.fromJsonString(Created))(yield* call('threads.create', { title: 'Release 2.4' })).id
            const enabled = Effect.map(
              call('triggers.list', { threadId: thread }),
              found => Schema.decodeUnknownSync(Schema.fromJsonString(Listed))(found).filter(trigger => trigger.enabled).length,
            )
            yield* call('messages.send', { thread, parts: [{ _tag: 'Text', text: 'Watch the release' }] })
            yield* call('wake.me', { threadId: thread, on: 'timer', target: '2h', message: 'Check the deploy' })
            yield* call('wake.me', { threadId: thread, on: 'timer', every: '6h', message: 'Look at the error rate' })
            const address = `${new URL(page.url()).origin}/?view=thread&thread=${thread}`
            yield* Effect.promise(() => page.goto(address))
            const panel = `[data-thread-panel="${thread}"]`
            yield* seeVisible(page, panel, 30_000)
            const line = `${panel} [data-part="reminders"]`
            yield* seeAttached(page, `${line} [data-part="reminders-next"]`)
            yield* openStatus(page, panel)
            yield* seeVisible(page, line, 15_000)
            yield* paths.shoot(page, `archived-wakes/${viewport.name}-01-armed.png`)

            // Archived from its own row, as a person does: its tab closes, and the page's toast says what went with it.
            yield* openThreads(page, viewport)
            const row = `#threads [data-thread="${thread}"]`
            yield* seeVisible(page, `${row} [data-part="row-title"]`)
            yield* openRowMenu(page, page.locator(row))
            yield* Effect.promise(() =>
              menuItem(page, 'More')
                .click()
                .then(() => menuItem(page, 'Archive').click()),
            )
            yield* seeText(page, '#toast', 'Archived “Release 2.4” · 2 triggers disabled')
            assert.strictEqual(yield* enabled, 0, 'archiving turned both off')
            yield* paths.shoot(page, `archived-wakes/${viewport.name}-02-archived.png`)

            yield* call('threads.unarchive', { thread })
            yield* Effect.promise(() => page.goto(address))
            yield* seeVisible(page, panel, 30_000)
            yield* openStatus(page, panel)
            const all = `${line} [data-reminders-action="all-on"]`
            yield* seeText(page, line, '2 disabled since archived')
            yield* seeVisible(page, all)
            assert.strictEqual(yield* enabled, 0, 'none comes back by itself')
            yield* paths.shoot(page, `archived-wakes/${viewport.name}-03-restored.png`)

            // Opened again, the banners are folded into the thread's one line, which still says that something is off.
            yield* Effect.promise(() => page.reload())
            yield* seeText(page, `${panel} [data-part="line-counts"]`, '2 triggers disabled')
            yield* paths.shoot(page, `archived-wakes/${viewport.name}-04-folded.png`)
            yield* openStatus(page, panel)
            yield* seeVisible(page, all)

            yield* Effect.promise(() => page.locator(`${line} [data-part="reminders-fold"]`).click())
            const one = `${line} [data-reminder-off] [data-reminder-action="on"][aria-label="Enable: Check the deploy"]`
            yield* seeVisible(page, one)
            const uncut = yield* Effect.promise(() =>
              page.locator(`${line} [data-reminders-action="toggle"]`).evaluate(fold => fold.scrollWidth <= fold.clientWidth),
            )
            assert.isTrue(uncut, 'the opened line has room for its words beside its two buttons')
            const ends = yield* Effect.promise(() =>
              page.locator(`${line} button:text("Enable")`).evaluateAll(buttons => buttons.map(button => Math.round(button.getBoundingClientRect().right))),
            )
            assert.strictEqual(ends.length, 3, 'one on the line and one in each row')
            assert.strictEqual(new Set(ends).size, 1, `every Enable ends on one edge: ${ends.join(', ')}`)
            const drawn = yield* Effect.promise(() => page.locator(all).evaluate(button => button.getBoundingClientRect().height))
            assert.isAtMost(drawn, 30, 'the button is no taller than on the other banners')
            // It is drawn 30 px high and takes a finger 21 px above and below its middle, as a row's word does.
            if (viewport.touch === true)
              for (const selector of [all, one]) {
                const reached = yield* Effect.promise(() =>
                  page
                    .locator(selector)
                    .first()
                    .evaluate(button => {
                      const box = button.getBoundingClientRect()
                      const middle = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
                      return [-21, 21].every(off => document.elementFromPoint(middle.x, middle.y + off) === button)
                    }),
                )
                assert.isTrue(reached, `${selector} is a 44 px target on a phone`)
              }
            yield* paths.shoot(page, `archived-wakes/${viewport.name}-05-unfolded.png`)

            const rows = Effect.promise(() =>
              page
                .locator(`${line} :is([data-reminder], [data-reminder-off])`)
                .evaluateAll(all => all.map(row => row.getAttribute('data-reminder') ?? row.getAttribute('data-reminder-off'))),
            )
            const before = yield* rows
            yield* Effect.promise(() => page.locator(one).first().click())
            yield* seeVisible(page, `${line} [data-reminder]`)
            assert.deepStrictEqual(yield* rows, before, 'a row turned on stays where it was')
            yield* seeText(page, line, '1 enabled · 1 disabled')
            assert.isTrue(
              yield* Effect.promise(() => page.locator(`${line} [data-reminders-action="toggle"]`).evaluate(fold => fold.scrollWidth <= fold.clientWidth)),
              'the counts fit beside the +',
            )
            assert.strictEqual(yield* enabled, 1, 'one is on again, the other still off')
            yield* seeText(page, `${panel} [data-part="line-counts"]:not(:has-text("disabled"))`, '1 trigger')
            yield* paths.shoot(page, `archived-wakes/${viewport.name}-06-one-on.png`)

            const last = `${line} [data-reminder-off] [data-reminder-action="on"]`
            yield* seeGone(page, all)
            yield* Effect.promise(() => page.locator(last).click())
            yield* seeGone(page, last)
            assert.strictEqual(yield* enabled, 2, 'both are on again')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process and Chromium, two viewports.
      90_000,
    )
  })
})
