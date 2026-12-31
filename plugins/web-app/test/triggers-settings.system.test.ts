import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, Schema } from 'effect'
import { liveTimeout, openLiveSession, platform, runPageCommand, seeAttached, seeText, seeVisible, text, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * The Triggers panel on the real server, desktop 1280 and phone 390: two triggers created through
 * `triggers.create`, one of them fired once through `triggers.runNow` so it has a history, both rows listed, the fired
 * one's history opened (the fire, its outcome and why), and the other switched off through the confirmation it asks
 * for — `triggers.get` then says one is disabled and the other is untouched.
 *
 * The triggers are made through the running server (`triggers.create`), which is the channel `notre wake` and a project
 * trigger file use: Settings › Triggers is the installation's list, so what it shows must be what those created, not rows
 * a fixture seeded. The history exists because the trigger fired — never because a timer was waited on: both sources are
 * far enough away (`every 30m`, `after 1h`) that nothing else fires during the test, and the action is a read
 * (`threads.list`), so one fire costs nothing.
 *
 * The panel's width and its 44 px controls on a phone are measured in `apps/web/test/settings-boxes.system.test.ts`.
 *
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/web-app/artifacts/triggers-settings-{desktop,phone}-01-list.png` and `-02-history.png`.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const mobile: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

const viewports: ReadonlyArray<Viewport> = [desktop, mobile]

/** The two triggers this test makes, by the name each is drawn and switched by. */
const sweep = 'nightly sweep'
const deploy = 'deploy watch'

type Invoke = (operation: string, input: Schema.Json) => Effect.Effect<unknown>

const Created = Schema.Struct({ id: Schema.String })
const Fired = Schema.Struct({ outcome: Schema.String })
const Got = Schema.Struct({ enabled: Schema.Boolean, fires: Schema.Number })

/**
 * A trigger of this installation, with the read action both rows share: `triggers.create` wants a source that will not
 * fire on its own during the test, and an action that spends nothing when `triggers.runNow` runs it once.
 */
const create = (invoke: Invoke, name: string, config: Schema.Json) =>
  Effect.map(
    invoke('triggers.create', { name, source: { type: 'timer', config }, action: { _tag: 'Invoke', operation: 'threads.list', input: {} } }),
    created => Schema.decodeUnknownSync(Created)(created).id,
  )

/** What an opened row's switch is called. */
const switchLabel = (page: Page, id: string) => Effect.promise(() => page.locator(`[data-trigger-toggle="${id}"]`).getAttribute('aria-label'))

describe('web: Settings › Triggers', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'two triggers are listed, the fired one opens its history, and one is disabled through its confirm at 1280 and 390 px',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors, invoke } = yield* openLiveSession('[]', { artifacts: new URL('../artifacts', import.meta.url).pathname })
          const fired = yield* create(invoke, sweep, { every: '30m' })
          const other = yield* create(invoke, deploy, { after: '1h' })
          // History comes from a fire, not from waiting: one test event through the same filter and journal.
          const fire = Schema.decodeUnknownSync(Fired)(yield* invoke('triggers.runNow', { id: fired, summary: 'a test event' }))
          assert.strictEqual(fire.outcome, 'fired', 'the test event ran the read action')

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* runPageCommand({ page, command: 'page.panel.open', input: { kind: 'triggers' } })
            yield* seeAttached(page, '#triggers-list')
            // Two triggers, each drawn with its own state: the installation's list, not one thread's wakes.
            assert.strictEqual(yield* Effect.promise(() => page.locator('#triggers-list [data-trigger]').count()), 2, 'both triggers are listed')
            for (const [id, name] of [
              [fired, sweep],
              [other, deploy],
            ] as const) {
              yield* seeAttached(page, `[data-trigger="${id}"][data-trigger-enabled="on"]`)
              assert.strictEqual(yield* text(page, `[data-trigger-title="${id}"]`), name, 'the row names its trigger')
            }
            // Each row says when it fires and how often it did, from the trigger's own count: one fire, singular; a one-shot has none.
            assert.strictEqual(yield* text(page, `[data-trigger-summary="${fired}"]`), 'Calls threads.list · every 30 minutes · 1 fire')
            assert.strictEqual(yield* text(page, `[data-trigger-summary="${other}"]`), 'Calls threads.list · after 1 hour')

            yield* paths.shoot(page, `triggers-settings-${viewport.name}-01-list.png`)

            // The history is the fired trigger's own: one fire, its outcome, and why it happened.
            yield* Effect.promise(() => page.locator(`#triggers-list [data-trigger-history="${fired}"]`).click())
            yield* seeAttached(page, `[data-history="${fired}"] [data-fire-list]`)
            assert.strictEqual(yield* Effect.promise(() => page.locator('[data-fire-outcome="fired"]').count()), 1, 'one fire is drawn')
            assert.strictEqual(yield* Effect.promise(() => page.locator(`[data-history="${other}"]`).count()), 0, 'the other row stays closed')
            // An opened row holds the switch, which names the trigger it switches.
            assert.strictEqual(yield* switchLabel(page, fired), `Disable ${sweep}`)
            yield* paths.shoot(page, `triggers-settings-${viewport.name}-02-history.png`)
            if (viewport !== mobile) {
              yield* Effect.promise(() => page.close())
              continue
            }

            // The other row opened: nothing fired yet. Its switch asks first, and nothing changes until that is answered.
            yield* Effect.promise(() => page.locator(`#triggers-list [data-trigger-history="${other}"]`).click())
            yield* seeAttached(page, `[data-history="${other}"] [data-fire-empty]`)
            assert.strictEqual(yield* switchLabel(page, other), `Disable ${deploy}`)
            yield* Effect.promise(() => page.locator(`#triggers-list [data-trigger-toggle="${other}"]`).click())
            yield* seeAttached(page, '#page-dialog')
            yield* seeText(page, '#page-dialog', `Disable ${deploy}?`)
            assert.strictEqual(
              yield* Effect.promise(() => page.locator(`[data-trigger="${other}"]`).getAttribute('data-trigger-enabled')),
              'on',
              'the row is unchanged while the confirmation is open',
            )
            yield* Effect.promise(() => page.locator('#page-dialog-confirm').click())
            // Bounded: a switch that never lands names the row it left on instead of spending the test's budget.
            yield* seeVisible(page, `[data-trigger="${other}"][data-trigger-enabled="off"]`)
            yield* seeText(page, '#triggers-notice', `Disabled ${deploy}. It keeps its history.`)
            // The fired row is untouched by the other row's switch, and its history is still there.
            yield* seeAttached(page, `[data-trigger="${fired}"][data-trigger-enabled="on"]`)
            yield* Effect.promise(() => page.locator(`#triggers-list [data-trigger-history="${fired}"]`).click())
            yield* seeAttached(page, `[data-history="${fired}"] [data-fire-list]`)
            yield* Effect.promise(() => page.close())
          }

          // What the page shows is what the operations say: one disabled, one still enabled with its fire.
          const disabled = Schema.decodeUnknownSync(Got)(yield* invoke('triggers.get', { id: other }))
          const untouched = Schema.decodeUnknownSync(Got)(yield* invoke('triggers.get', { id: fired }))
          assert.isFalse(disabled.enabled, 'triggers.get says the switched row is disabled')
          assert.strictEqual(disabled.fires, 0, 'and that it never fired')
          assert.isTrue(untouched.enabled, 'the other trigger is still enabled')
          assert.strictEqual(untouched.fires, 1, 'with the one fire this test made')

          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      liveTimeout,
    )
  })
})
