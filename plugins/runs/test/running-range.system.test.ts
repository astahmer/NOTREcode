import { assert, describe, it } from '@effect/vitest'
import { Effect, Path, type Schema } from 'effect'
import { fill, press, openSession, openMenu, openSettings, platform, seeText, seeVisible } from '@notrecode/web-plugin/testing'

type Page = Parameters<typeof seeVisible>[0]

const script = JSON.stringify([{ text: ['Writing.'], toolCalls: [{ name: 'demo_write', params: { text: 'Notes' } }] }])

const drag = async (page: Page, phone: boolean, steps: number, draft: string) => {
  const box = await page.getByRole('slider', { name: 'Maximum' }).evaluate(input => {
    const target = input.parentElement!
    const { x, y, width, height } = target.getBoundingClientRect()
    return { x: x + width / 2, y: y + height / 2, step: target.parentElement!.getBoundingClientRect().width / 21 }
  })
  const from = { x: box.x, y: box.y }
  const to = { x: box.x + steps * box.step, y: box.y }
  const touch = phone ? await page.context().newCDPSession(page) : undefined
  try {
    if (touch) {
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] })
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [to] })
    } else {
      await page.mouse.move(from.x, from.y)
      await page.mouse.down()
      await page.mouse.move(to.x, to.y, { steps: 3 })
    }
    await page.locator('[data-running-value]').filter({ hasText: draft }).waitFor({ timeout: 5000 })
  } finally {
    if (touch) {
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await touch.detach()
    } else await page.mouse.up()
  }
}

describe('Running here', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'shows the running range beside the named thread',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const { open, paths, invoke: call } = yield* openSession(script, { artifacts: path.resolve(import.meta.dirname, '..', 'artifacts') })
          let first = true
          for (const width of [1280, 390])
            for (const colorScheme of ['light', 'dark'] as const) {
              const viewport = { name: String(width), width, height: width === 390 ? 844 : 800, touch: width === 390, colorScheme }
              const page = yield* open(viewport)
              if (first) {
                yield* call('plugins.enable', { id: 'backlog' })
                yield* fill(page, '#message-draft', 'Write release notes')
                yield* press(page, '#message-draft', 'Enter')
                yield* seeText(page, '#approval', 'Demo write')
                first = false
              }
              yield* openMenu(page, viewport)
              const chip = '[data-status-item="runs.here"]'
              yield* seeVisible(page, chip, 15000)
              yield* Effect.promise(() => (width === 390 ? page.locator(chip).first().tap() : page.locator(chip).first().click()))
              yield* seeText(page, '[data-status-more]', 'All runs')
              yield* seeText(page, '[data-status-rows]', 'Write release notes')

              const set = (key: string, value: Schema.Json) => call('config.set', { key: 'runs.' + key, value, scope: 'installation' })
              const range = '[data-running-range]'
              yield* seeVisible(page, range, 15000)
              const value = '[data-running-value]'
              const saved = (low: number, high: number) =>
                Effect.promise(() =>
                  page
                    .locator(
                      '[data-running-range][aria-busy="false"]:not([data-drafting]):has(input[aria-label="Minimum"][aria-valuenow="' +
                        low +
                        '"]):has(input[aria-label="Maximum"][aria-valuenow="' +
                        high +
                        '"])',
                    )
                    .waitFor({ timeout: 10000 }),
                )
              for (const [name, minimum, maximum, summary] of [
                ['off', 0, null, 'No limits'],
                ['room', 4, 10, '4 – 10'],
                ['maximum', 1, 1, 'Exactly 1'],
                ['paused', 2, 8, '2 – 8'],
              ] as const) {
                yield* set('pool', { paused: name === 'paused', every: 0 })
                yield* set('maxRunningTurns', maximum)
                yield* set('minRunningTurns', minimum)
                yield* seeText(page, value, summary)
                yield* paths.shoot(page, 'range-' + name + '-' + width + '-' + colorScheme + '.png')
                const layout = yield* Effect.promise(() =>
                  page.locator(range).evaluate(root => {
                    const title = root.firstElementChild!.firstElementChild!.getBoundingClientRect()
                    const label = root.querySelector('[data-running-value]')!.getBoundingClientRect()
                    const heading = document.querySelector('[data-status-group="asks"] > *')!
                    const handles = Array.from(root.querySelectorAll('input'), input => input.parentElement!.getBoundingClientRect())
                    return {
                      height: root.getBoundingClientRect().height,
                      offset: title.y - label.y,
                      indent: title.x - heading.getBoundingClientRect().x - parseFloat(getComputedStyle(heading).paddingLeft),
                      targets: handles.map(rect => Math.min(rect.width, rect.height)),
                      rings: root.querySelectorAll('[data-index] > span').length,
                    }
                  }),
                )
                assert.equal(layout.height, width === 390 ? 86 : 66)
                assert.equal(layout.offset, 0)
                assert.equal(layout.indent, 0)
                assert.equal(layout.rings, name === 'maximum' ? 1 : 2)
                if (width === 390) assert.deepEqual(layout.targets, [44, 44])
                if (name === 'maximum' && colorScheme === 'light') {
                  const low = page.getByRole('slider', { name: 'Minimum' })
                  const high = page.getByRole('slider', { name: 'Maximum' })
                  yield* Effect.promise(async () => {
                    await low.focus()
                    await page.keyboard.press('Tab')
                    assert.isTrue(await high.evaluate(input => input === document.activeElement))
                    await page.keyboard.press('Shift+Tab')
                    assert.isTrue(await low.evaluate(input => input === document.activeElement))
                    await page.keyboard.press('ArrowLeft')
                  })
                  yield* saved(0, 1)
                  yield* Effect.promise(() => low.press('ArrowRight'))
                  yield* saved(1, 1)
                  yield* Effect.promise(() => drag(page, width === 390, -1, 'At most 1'))
                  yield* saved(0, 1)
                  yield* set('minRunningTurns', 1)
                  yield* saved(1, 1)
                  yield* Effect.promise(() => drag(page, width === 390, 3, '1 – 4'))
                  yield* saved(1, 4)
                }
              }
              if (width === 1280 && colorScheme === 'light') {
                yield* Effect.promise(() => page.getByRole('slider', { name: 'Maximum' }).press('ArrowRight'))
                yield* saved(2, 9)
                yield* Effect.promise(() => drag(page, false, 3, '2 – 12'))
                yield* saved(2, 12)
              }
              const settings = yield* open(viewport)
              yield* openSettings(settings, viewport)
              const row = settings
                .locator('[data-settings-section]')
                .filter({ hasText: /^Runs$/ })
                .first()
              yield* Effect.promise(() => row.click({ timeout: 15000 }))
              yield* seeVisible(settings, range, 15000)
              yield* seeText(settings, value, width === 1280 && colorScheme === 'light' ? '2 – 12' : '2 – 8')
              assert.equal((yield* Effect.promise(() => settings.locator(range).boundingBox()))?.height, width === 390 ? 86 : 66)
              yield* seeVisible(settings, '[data-config-plugin="runs"]', 15000)
              const edges = yield* Effect.promise(() =>
                settings.locator(range).evaluate(root => {
                  const rows = document.querySelector('[data-config-plugin="runs"]')!.getBoundingClientRect()
                  const title = root.firstElementChild!.firstElementChild!.getBoundingClientRect()
                  const label = root.querySelector('[data-running-value]')!.getBoundingClientRect()
                  const track = root.querySelector('[data-key="running"] > div > div')!.getBoundingClientRect()
                  return [title.left - rows.left, label.right - rows.right, track.left - rows.left, track.right - rows.right]
                }),
              )
              assert.deepEqual(edges, [0, 0, 0, 0])
              yield* paths.shoot(settings, 'range-settings-' + width + '-' + colorScheme + '.png')
            }
        }).pipe(Effect.scoped),
      // Four browser contexts per surface, including cold startup and full-page screenshot encoding.
      180_000,
    )
  })
})
