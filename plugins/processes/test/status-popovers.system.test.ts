import { assert, describe, it } from '@effect/vitest'
import type { Locator, Page } from '@playwright/test'
import { Effect, Schedule, Schema } from 'effect'
import { openMenu, openSession, platform, pressKey, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * Both status bar popovers on the real page: the Status bar items popover (every item with a grip, its icon, its title
 * and an eye; drag and Alt+↑/↓ reorder; Reset to default; Escape and the Items button close it; a change survives a
 * reload) and the Processes popover (rows grouped by thread, Stop runs `processes.stop`, a thread's arrow opens it and a
 * process row opens the Processes panel). Desktop at 1280 and a phone at 390, both dark. Screenshots under
 * `apps/web/artifacts/status-popovers/after/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800, colorScheme: 'dark' }
const phone: Viewport = { name: 'phone', width: 390, height: 844, colorScheme: 'dark', touch: true }
const script = JSON.stringify([])

const Created = Schema.Struct({ id: Schema.String })
const ListedProcesses = Schema.Array(Schema.Struct({ name: Schema.String, status: Schema.String }))
const StoredSettings = Schema.Struct({ settings: Schema.Array(Schema.Struct({ value: Schema.Json })) })

const keepAlive = 'node -e "setInterval(() => {}, 1000)"'

const wait = (locator: Locator, state: 'visible' | 'attached' | 'detached' | 'hidden' = 'visible', timeout = 30_000) =>
  Effect.promise(() => locator.first().waitFor({ state, timeout }))

const ready = (page: Page) => wait(page.locator('#thread-view [data-wb-root]:not([data-wb-loading])'))

const frames = (page: Page) =>
  Effect.promise(() => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))))

const seed = (invoke: (operation: string, input: Schema.Json) => Effect.Effect<Schema.Json, unknown>) =>
  Effect.gen(function* () {
    const first = (yield* Schema.decodeUnknownEffect(Created)(yield* invoke('threads.create', { title: 'Fix the flaky login test' }))).id
    const second = (yield* Schema.decodeUnknownEffect(Created)(yield* invoke('threads.create', { title: 'Trim the web bundle' }))).id
    yield* invoke('processes.start', { name: 'web-dev', command: keepAlive, thread: first, ports: { web: 5173 } })
    yield* invoke('processes.start', { name: 'lint-watch', command: keepAlive, thread: first })
    yield* invoke('processes.start', { name: 'docs-watch', command: keepAlive, thread: second })
    yield* invoke('processes.start', { name: 'notes', command: keepAlive })
    // A terminal on the first thread, started by the operation itself: no drawn page is needed.
    yield* invoke('processes.start', { name: 'shell', command: keepAlive, thread: first, terminal: { cols: 80, rows: 24 } })

    return { first, second }
  })

const itemsOrder = (page: Page) =>
  Effect.promise(() =>
    page.locator('[data-status-items] [data-status-items-row]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-status-items-row') ?? '')),
  )

const scrollItemsToWatchtower = (page: Page) =>
  Effect.gen(function* () {
    const row = page.locator('[data-status-items-row]', { hasText: 'Watchtower' }).first()
    yield* Effect.promise(() => row.scrollIntoViewIfNeeded())
    assert.isTrue(
      yield* Effect.promise(() =>
        page.evaluate(() => {
          const target = [...document.querySelectorAll('[data-status-items-row]')].find(node => (node.textContent ?? '').trim() === 'Watchtower')
          const list = document.querySelector('[data-status-items] ul')
          if (target === undefined || list === null) return false
          const rowBox = target.getBoundingClientRect()
          const listBox = list.getBoundingClientRect()
          return rowBox.top >= listBox.top - 1 && rowBox.bottom <= listBox.bottom + 1
        }),
      ),
      'the Watchtower row lies inside the list visible box after scrolling to it',
    )
  })

const scrollItemsTop = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const list = document.querySelector('[data-status-items] ul')
      if (list !== null) list.scrollTop = 0
    }),
  )

const waitItemsOrder = (page: Page, expected: ReadonlyArray<string>) =>
  Effect.promise(async () => {
    for (let attempt = 0; attempt < 600; attempt += 1) {
      const current = await page
        .locator('[data-status-items] [data-status-items-row]')
        .evaluateAll(nodes => nodes.map(node => node.getAttribute('data-status-items-row') ?? ''))
      if (current.join('\n') === expected.join('\n')) return
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())))
    }
    const actual = await page
      .locator('[data-status-items] [data-status-items-row]')
      .evaluateAll(nodes => nodes.map(node => node.getAttribute('data-status-items-row') ?? ''))
    throw new Error(`the items order is ${actual.join(', ')}; expected ${expected.join(', ')}`)
  })

const waitActiveEye = (page: Page, id: string) =>
  Effect.promise(async () => {
    await page.waitForFunction(expected => document.activeElement?.getAttribute('data-status-items-eye') === expected, id, { timeout: 20_000 })
  })

const withinPage = (page: Page, selector: string) =>
  Effect.promise(() =>
    page.evaluate(rootSelector => {
      const root = document.querySelector(rootSelector)
      if (root === null) return { ok: false, detail: `no ${rootSelector}` }
      const room = window.innerWidth
      const outside = [root, ...root.querySelectorAll('*')].flatMap(element => {
        const rect = element.getBoundingClientRect()
        if (rect.width <= 1 || rect.height <= 1) return []
        if (rect.left >= -0.5 && rect.right <= room + 0.5) return []
        return [`${element.tagName.toLowerCase()} ${rect.left.toFixed(1)}..${rect.right.toFixed(1)}`]
      })
      const box = root.getBoundingClientRect()
      return {
        ok: box.left >= -0.5 && box.right <= room + 0.5 && root.scrollWidth <= room + 0.5 && outside.length === 0,
        detail: JSON.stringify({ room, box: [box.left, box.right], scrollWidth: root.scrollWidth, outside: outside.slice(0, 6) }),
      }
    }, selector),
  )

const heightsAtLeast = (page: Page, selector: string, height: number) =>
  Effect.gen(function* () {
    const measured = yield* Effect.promise(() => page.locator(selector).evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().height)))
    assert.isAtLeast(measured.length, 1, `${selector} is drawn`)
    for (const each of measured) assert.isAtLeast(each + 0.5, height, `${selector} is ${each.toFixed(1)} px tall`)
  })

const touchDrag = (page: Page, row: string, onto: string, from: { readonly x: number; readonly y: number }) =>
  Effect.promise(async () => {
    const cdp = await page.context().newCDPSession(page)
    const points = (at: { readonly x: number; readonly y: number }) => [{ x: Math.round(at.x), y: Math.round(at.y), id: 0, radiusX: 8, radiusY: 8, force: 1 }]
    const frame = () => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())))
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: points(from) })
    await frame()
    await frame()
    const steps = 8
    for (let step = 1; step <= steps; step += 1) {
      const at = await page.evaluate(
        ({ id, fraction }) => {
          const box = document.querySelector(`[data-status-items-row="${id}"]`)?.getBoundingClientRect()
          return box === undefined ? null : { y: box.top + box.height * fraction }
        },
        { id: onto, fraction: 0.75 },
      )
      if (at === null) throw new Error(`the target row ${onto} is not drawn`)
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: points({ y: from.y + ((at.y - from.y) * step) / steps, x: from.x }),
      })
      await frame()
    }
    await page.waitForFunction(id => document.querySelector(`[data-status-items-row="${id}"]`)?.hasAttribute('data-dragging') === true, row, {
      timeout: 10_000,
    })
    assert.isAbove(await page.locator('[data-drop-edge]').count(), 0, 'a landing line shows while dragging')
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await frame()
    await frame()
    await cdp.detach()
  })

const iconCentres = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const centre = (element: Element | null) => {
        if (element === null) return null
        const rect = element.getBoundingClientRect()
        return rect.left + rect.width / 2
      }
      const groupOpen = document.querySelector('[data-status-group-open] span')
      const act = document.querySelector('[data-status-act] span')
      const more = document.querySelector('[data-status-more] > span:last-child')
      const title = document.querySelector('[data-status-rows] [role="group"]')?.querySelector('span') ?? null
      const dot = document.querySelector('[data-status-row]')?.firstElementChild ?? null
      return {
        groupOpen: centre(groupOpen),
        act: centre(act),
        more: centre(more),
        titleLeft: title === null ? null : title.getBoundingClientRect().left,
        dotLeft: dot === null ? null : dot.getBoundingClientRect().left,
      }
    }),
  )

const assertAlignedIcons = (page: Page, label: string) =>
  Effect.gen(function* () {
    const values = yield* iconCentres(page)
    assert.isNotNull(values.groupOpen, `${label}: the group arrow icon is drawn`)
    assert.isNotNull(values.act, `${label}: the Stop icon is drawn`)
    assert.isNotNull(values.more, `${label}: the more chevron is drawn`)
    const centres = [values.groupOpen, values.act, values.more].filter((value): value is number => value !== null)
    assert.strictEqual(centres.length, 3)
    assert.isAtMost(Math.max(...centres) - Math.min(...centres), 1, `${label}: the right-end icons share one centre line (${centres.join(', ')})`)
    assert.isNotNull(values.titleLeft, `${label}: the first heading title is drawn`)
    assert.isNotNull(values.dotLeft, `${label}: the first row dot is drawn`)
    if (values.titleLeft !== null && values.dotLeft !== null)
      assert.isAtMost(
        Math.abs(values.titleLeft - values.dotLeft),
        1,
        `${label}: the heading title starts on the row dot x (${values.titleLeft} vs ${values.dotLeft})`,
      )
  })

const waitForStoredRegion = (
  invoke: (operation: string, input: Schema.Json) => Effect.Effect<Schema.Json, unknown>,
  holds: (value: Schema.Json | undefined) => boolean,
) =>
  invoke('config.get', { key: 'web.regions' }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(StoredSettings)),
    Effect.map(({ settings }) => holds(settings[0]?.value)),
    Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: saved => saved }),
    Effect.asVoid,
    Effect.timeout('15 seconds'),
  )

const waitForSavedRegion = (invoke: (operation: string, input: Schema.Json) => Effect.Effect<Schema.Json, unknown>, text: string) =>
  waitForStoredRegion(invoke, value => JSON.stringify(value ?? null).includes(text))

describe('both status bar popovers', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'desktop: the Status bar items popover shows, drags, moves by key, resets, closes and keeps a change across reload',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors, invoke } = yield* openSession(script)
          yield* seed(invoke)
          const page = yield* open(desktop)
          yield* ready(page)

          // a. Open the items popover and take its first picture.
          yield* Effect.promise(() => page.locator('#status-items-menu').click())
          yield* wait(page.locator('[data-status-items] [data-status-items-row]'))
          const titles = yield* Effect.promise(() =>
            page.locator('[data-status-items] [data-status-items-row]').evaluateAll(nodes => nodes.map(node => (node.textContent ?? '').trim())),
          )
          assert.include(titles, 'Watchtower', 'the popover lists Watchtower')
          yield* wait(page.locator('#threads:not([aria-busy="true"])'), 'attached')
          yield* scrollItemsToWatchtower(page)
          yield* paths.shoot(page, 'status-popovers/after/items-end-1280.png')
          yield* scrollItemsTop(page)
          yield* paths.shoot(page, 'status-popovers/after/items-1280.png')
          const initial = yield* itemsOrder(page)
          assert.isAtLeast(initial.length, 3, 'the popover lists several items')

          // b. The eye of Processes.running (hidden by default) shows it on the bar, and the popover stays open.
          yield* Effect.promise(() => page.locator('[data-status-items-eye="processes.running"]').click())
          yield* wait(page.locator('[data-statusbar] [data-ui-item="processes.running"]'))
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-status-items]').count()), 1, 'the popover stays open')
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-status-items-eye="processes.running"]').getAttribute('aria-pressed')), 'true')
          assert.deepStrictEqual(yield* itemsOrder(page), initial, 'showing an item keeps every row in its place')

          // c. Drag the third row above the first with the mouse; the picture is taken while the button is still down.
          const third = initial[2]
          assert.isDefined(third)
          if (third === undefined) return yield* Effect.die(new Error('the popover has no third row'))
          const firstRow = page.locator('[data-status-items-row]').nth(0)
          const thirdRow = page.locator('[data-status-items-row]').nth(2)
          const gripBox = yield* Effect.promise(() => thirdRow.locator('[data-status-items-grip]').boundingBox())
          const firstBox = yield* Effect.promise(() => firstRow.boundingBox())
          if (gripBox === null || firstBox === null) return yield* Effect.die(new Error('the rows are not drawn'))
          yield* Effect.promise(async () => {
            await page.mouse.move(gripBox.x + gripBox.width / 2, gripBox.y + gripBox.height / 2)
            await page.mouse.down()
            await page.mouse.move(gripBox.x + gripBox.width / 2, gripBox.y + gripBox.height / 2 + 8, { steps: 3 })
            await page.mouse.move(gripBox.x + gripBox.width / 2, firstBox.y + 2, { steps: 12 })
          })
          yield* wait(page.locator(`[data-status-items-row="${third}"][data-dragging]`), 'attached')
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-shell-tip]:popover-open').count()), 0, 'no tip opens while a row is dragged')
          yield* paths.shoot(page, 'status-popovers/after/items-drag-1280.png')
          yield* Effect.promise(() => page.mouse.up())
          const dragged = [third, ...initial.filter(id => id !== third)]
          yield* waitItemsOrder(page, dragged)
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-status-items]').count()), 1, 'the popover stays open after the drop')
          const shown = yield* Effect.promise(() =>
            page
              .locator('[data-status-items-row][data-hidden="false"]')
              .evaluateAll(nodes => nodes.map(node => node.getAttribute('data-status-items-row') ?? '')),
          )
          const onBar = yield* Effect.promise(() =>
            page
              .locator('[data-statusbar] [data-ui-region="statusbar.items"] > [data-ui-item]')
              .evaluateAll(nodes => nodes.map(node => node.getAttribute('data-ui-item') ?? '')),
          )
          const shownOnBar = onBar.filter(id => shown.includes(id))
          assert.strictEqual(shownOnBar[0], third, 'the moved row is first among the shown items on the bar')

          // d. Alt+ArrowDown moves it one place down and keeps the focus on its eye; Tab leaves for another control in the popover.
          const movedEye = page.locator(`[data-status-items-eye="${third}"]`)
          yield* Effect.promise(() => movedEye.focus())
          yield* pressKey(page, 'Alt+ArrowDown')
          const stepped = [initial[0] ?? '', third, ...initial.slice(1).filter(id => id !== third)]
          yield* waitItemsOrder(page, stepped)
          yield* waitActiveEye(page, third)
          yield* pressKey(page, 'Tab')
          const afterTab = yield* Effect.promise(() =>
            page.evaluate(() => {
              const active = document.activeElement
              return {
                inside: active !== null && active.closest('[data-status-items]') !== null,
                eye: active?.getAttribute('data-status-items-eye') ?? '',
              }
            }),
          )
          assert.isTrue(afterTab.inside, 'Tab stays inside the popover on its next control')
          assert.notStrictEqual(afterTab.eye, third, 'Tab leaves the moved eye for another control')

          // e. Reset to default puts the first order back, disables itself and keeps the popover open.
          yield* Effect.promise(() => page.locator('[data-status-reset]').click())
          yield* waitItemsOrder(page, initial)
          assert.strictEqual(
            yield* Effect.promise(() => page.locator('[data-status-reset]').isDisabled()),
            true,
            'Reset to default disables itself at the default',
          )
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-status-items]').count()), 1, 'the popover stays open after Reset')
          yield* waitForStoredRegion(invoke, value => !JSON.stringify(value ?? null).includes('goals.goal'))

          // f. Escape closes it and gives the focus back to its button; pressing the button while open closes it and keeps it closed.
          yield* pressKey(page, 'Escape')
          yield* wait(page.locator('[data-status-items]'), 'detached')
          yield* Effect.promise(async () => {
            await page.waitForFunction(() => document.activeElement?.id === 'status-items-menu', undefined, { timeout: 20_000 })
          })
          yield* Effect.promise(() => page.locator('#status-items-menu').click())
          yield* wait(page.locator('[data-status-items]'))
          yield* Effect.promise(() => page.locator('#status-items-menu').click())
          yield* wait(page.locator('[data-status-items]'), 'detached')
          yield* frames(page)
          assert.strictEqual(
            yield* Effect.promise(() => page.locator('[data-status-items]').count()),
            0,
            'the popover stays closed after the second animation frame',
          )

          // g. One change survives a reload: goals.goal is hidden, saved, and still hidden after reloading.
          yield* Effect.promise(() => page.locator('#status-items-menu').click())
          yield* wait(page.locator('[data-status-items]'))
          yield* Effect.promise(() => page.locator('[data-status-items-eye="goals.goal"]').click())
          yield* wait(page.locator('[data-status-items-eye="goals.goal"][aria-pressed="false"]'))
          yield* waitForSavedRegion(invoke, 'goals.goal')
          yield* Effect.promise(() => page.reload())
          yield* ready(page)
          yield* Effect.promise(() => page.locator('#status-items-menu').click())
          yield* wait(page.locator('[data-status-items-eye="goals.goal"][aria-pressed="false"]'))

          assert.deepStrictEqual(pageErrors, [], 'no page errors on the desktop items popover')
        }).pipe(Effect.scoped),
      // Justified: one dev process per session, Chromium, real mouse and keyboard interactions and a reload.
      180_000,
    )

    // Alt+↓ then Tab, with no wait in between: the focus must stay on the next control. With `hold`, the moved eye's
    // focus() call lands about 50 ms late, after Tab, as the status bar's own focus command did before the fix.
    const tabRightAfterKeyboardMove = (hold: boolean) =>
      Effect.gen(function* () {
        const { open, pageErrors, invoke } = yield* openSession(script)
        yield* seed(invoke)
        const page = yield* open(desktop)
        yield* ready(page)
        yield* Effect.promise(() => page.locator('#status-items-menu').click())
        yield* wait(page.locator('[data-status-items] [data-status-items-row]'))
        const initial = yield* itemsOrder(page)
        assert.isAtLeast(initial.length, 3, 'the popover lists several items')
        const third = initial[2]
        assert.isDefined(third)
        if (third === undefined) return yield* Effect.die(new Error('the popover has no third row'))

        const movedEye = page.locator(`[data-status-items-eye="${third}"]`)
        yield* Effect.promise(() => movedEye.focus())
        if (hold) {
          // From here on the moved eye's focus call waits three animation frames (about 50 ms) before it lands.
          yield* Effect.promise(() =>
            page.evaluate(() => {
              // SAFETY: the patch forwards the caller's own arguments to the native focus, unchanged.
              const native = HTMLElement.prototype.focus
              const forward = (self: HTMLElement, args: Array<unknown>) => native.apply(self, args as never)
              HTMLElement.prototype.focus = function (this: HTMLElement, ...args: Array<unknown>) {
                if (!this.hasAttribute('data-status-items-eye')) return forward(this, args)
                let waiting = 3
                const land = () => {
                  waiting -= 1
                  if (waiting > 0) requestAnimationFrame(land)
                  else forward(this, args)
                }
                requestAnimationFrame(land)
              }
            }),
          )
        }

        yield* pressKey(page, 'Alt+ArrowDown')
        yield* pressKey(page, 'Tab')
        // Twelve animation frames (about 200 ms at 60 Hz) let a held focus call land before the check.
        for (let frame = 0; frame < 12; frame++) yield* frames(page)
        const afterTab = yield* Effect.promise(() =>
          page.evaluate(() => {
            const active = document.activeElement
            return {
              inside: active !== null && active.closest('[data-status-items]') !== null,
              eye: active?.getAttribute('data-status-items-eye') ?? '',
            }
          }),
        )
        assert.isTrue(afterTab.inside, 'Tab stays inside the popover on its next control')
        assert.notStrictEqual(afterTab.eye, third, 'Tab leaves the moved eye for another control')
        assert.deepStrictEqual(pageErrors, [], 'no page errors after a keyboard move')
      }).pipe(Effect.scoped)

    it.effect(
      'desktop: Tab right after a keyboard move goes to the next control and stays there, even when the moved eye’s focus call lands late',
      () => tabRightAfterKeyboardMove(true),
      // Justified: one dev process per session and Chromium, real keyboard presses and a held focus call.
      180_000,
    )

    it.effect('desktop: Tab right after a keyboard move goes to the next control and stays there', () => tabRightAfterKeyboardMove(false), 180_000)

    it.effect(
      'desktop: the Processes popover groups by thread, stops a process, opens a thread and opens the Processes panel',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors, invoke } = yield* openSession(script)
          const { second } = yield* seed(invoke)
          const page = yield* open(desktop)
          yield* ready(page)

          // Show the hidden Processes item as in the items popover, close it, then open the Processes popover from its chip.
          yield* Effect.promise(() => page.locator('#status-items-menu').click())
          yield* wait(page.locator('[data-status-items]'))
          yield* Effect.promise(() => page.locator('[data-status-items-eye="processes.running"]').click())
          yield* wait(page.locator('[data-statusbar] [data-ui-item="processes.running"]'))
          yield* pressKey(page, 'Escape')
          yield* wait(page.locator('[data-status-items]'), 'detached')
          const chip = page.locator('#status-item-processes-running')
          yield* wait(chip)
          yield* Effect.promise(() => chip.click())
          yield* wait(page.locator('[data-status-rows="processes.running"][aria-busy="false"]'))

          const groupTitles = yield* Effect.promise(() =>
            page.locator('[data-status-rows] [role="group"]').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label') ?? '')),
          )
          assert.strictEqual(groupTitles.length, 3, 'two threads and the unowned group')
          assert.deepStrictEqual(
            groupTitles.slice(0, 2).toSorted(),
            ['Fix the flaky login test', 'Trim the web bundle'].toSorted(),
            'the two thread titles are the first two groups',
          )
          assert.strictEqual(groupTitles[2], 'Not in a thread', 'the last group is the one without a thread')
          const words = yield* Effect.promise(() => page.locator('[data-status-rows]').innerText())
          assert.notMatch(words, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/iu, 'no visible text is a uuid')
          yield* assertAlignedIcons(page, 'processes at 1280')
          yield* paths.shoot(page, 'status-popovers/after/processes-1280.png')

          // Stop lint-watch: its row leaves, the list stays open, and the server says it no longer runs.
          yield* Effect.promise(() => page.locator('[data-status-act="lint-watch"]').click())
          yield* wait(page.locator('[data-status-row="lint-watch"]'), 'detached')
          yield* wait(page.locator('[data-status-rows="processes.running"]'))
          const listed = yield* Schema.decodeUnknownEffect(ListedProcesses)(yield* invoke('processes.list', {}))
          const stopped = listed.find(process => process.name === 'lint-watch')
          assert.isDefined(stopped, 'lint-watch is still recorded')
          assert.notStrictEqual(stopped?.status, 'running', 'lint-watch no longer runs')

          // The arrow of "Trim the web bundle" closes the list and opens that thread.
          yield* Effect.promise(() => page.locator(`[data-status-group="${second}"] [data-status-group-open]`).click())
          yield* wait(page.locator('[data-status-rows]'), 'detached')
          yield* wait(page.locator(`[data-thread-panel="${second}"] #thread-title`))
          assert.strictEqual(
            (yield* Effect.promise(() => page.locator(`[data-thread-panel="${second}"] #thread-title`).innerText())).trim(),
            'Trim the web bundle',
          )

          // Open the list again and press web-dev's row: the Processes panel is open.
          yield* Effect.promise(() => page.locator('#status-item-processes-running').click())
          yield* wait(page.locator('[data-status-rows="processes.running"][aria-busy="false"]'))
          yield* Effect.promise(() => page.locator('[data-status-row="web-dev"]').click())
          yield* wait(page.locator('[data-status-rows]'), 'detached')
          yield* wait(page.locator('#processes-panel'))

          assert.deepStrictEqual(pageErrors, [], 'no page errors on the desktop Processes popover')
        }).pipe(Effect.scoped),
      // Justified: one dev process per session, Chromium, real clicks and several operation reads.
      150_000,
    )

    it.effect(
      'phone: both popovers fit the page, keep 44 px targets, and a touch drag moves the first row to the second place',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors, invoke } = yield* openSession(script)
          yield* seed(invoke)
          const page = yield* open(phone)
          yield* ready(page)

          // The phone draws the status bar in its Search screen's App group: open it, then the items popover.
          yield* openMenu(page, phone)
          yield* wait(page.locator('#search-screen'))
          yield* wait(page.locator('#search-screen [data-statusbar]'))
          yield* Effect.promise(() => page.locator('#status-items-menu').tap())
          yield* wait(page.locator('[data-status-items] [data-status-items-row]'))
          yield* paths.shoot(page, 'status-popovers/after/items-390.png')
          // The phone's start screen is the composer and draws no thread list (#threads is absent there): wait for the composer.
          yield* wait(page.locator('#message-draft').first(), 'attached')
          yield* scrollItemsToWatchtower(page)
          yield* paths.shoot(page, 'status-popovers/after/items-end-390.png')
          yield* scrollItemsTop(page)

          yield* heightsAtLeast(page, '[data-status-items] [data-status-items-eye]', 44)
          yield* heightsAtLeast(page, '[data-status-items] [data-status-items-row]', 44)
          const itemsFit = yield* withinPage(page, '[data-status-items]')
          assert.isTrue(itemsFit.ok, `the items popover fits the page: ${itemsFit.detail}`)

          // A pull from the heading still drags the sheet: it follows while held, springs back on release, and stays open.
          const headingBox = yield* Effect.promise(() => page.locator('[data-status-items] p').first().boundingBox())
          if (headingBox === null) return yield* Effect.die(new Error('the items heading is not drawn'))
          const topOfPopup = () => Effect.promise(() => page.locator('[data-status-items]').evaluate(node => node.getBoundingClientRect().top))
          const restTop = yield* topOfPopup()
          const pull = yield* Effect.promise(() => page.context().newCDPSession(page))
          const atHeading = { x: headingBox.x + headingBox.width / 2, y: headingBox.y + headingBox.height / 2 }
          yield* Effect.promise(async () => {
            const points = (y: number) => [{ x: Math.round(atHeading.x), y: Math.round(y), id: 0, radiusX: 8, radiusY: 8, force: 1 }]
            await pull.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: points(atHeading.y) })
            await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())))
            for (let step = 1; step <= 4; step += 1) {
              await pull.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: points(atHeading.y + 10 * step) })
              await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())))
            }
          })
          assert.isAbove(yield* topOfPopup(), restTop + 8, 'the sheet follows a pull from its heading')
          const heldTransform = yield* Effect.promise(() =>
            page.evaluate(() => {
              let at = document.querySelector('[data-status-items]')
              while (at !== null) {
                if (at instanceof HTMLElement && at.style.transform !== '') return at.style.transform
                at = at.parentElement
              }
              return ''
            }),
          )
          assert.include(heldTransform, 'translateY', 'the sheet carries a transform while held')
          yield* Effect.promise(async () => {
            await pull.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
            await pull.detach()
          })
          yield* Effect.promise(async () => {
            await page.waitForFunction(
              expected => Math.abs((document.querySelector('[data-status-items]')?.getBoundingClientRect().top ?? -999) - expected) <= 1,
              restTop,
              { timeout: 10_000 },
            )
          })
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-status-items]').count()), 1, 'the popover stays open after the pull')

          // A touch drag of the first row's grip above the second row's middle puts the first row in second place.
          const before = yield* itemsOrder(page)
          assert.isAtLeast(before.length, 3, 'the items popover lists several rows')
          const first = before[0]
          const second = before[1]
          assert.isDefined(first)
          assert.isDefined(second)
          if (first === undefined || second === undefined) return yield* Effect.die(new Error('no first two status rows'))
          const gripBox = yield* Effect.promise(() => page.locator(`[data-status-items-row="${first}"] [data-status-items-grip]`).boundingBox())
          if (gripBox === null) return yield* Effect.die(new Error('the status rows are not drawn'))
          const finger = { x: gripBox.x + gripBox.width / 2, y: gripBox.y + gripBox.height / 2 }
          const lands = yield* Effect.promise(() =>
            page.evaluate(({ x, y }) => {
              const element = document.elementFromPoint(x, y)
              return element !== null && element.closest('[data-status-items-grip]') !== null
            }, finger),
          )
          assert.isTrue(lands, 'the finger lands on the first row grip')
          yield* touchDrag(page, first, second, finger)
          yield* waitItemsOrder(page, [second, first, ...before.slice(2)])

          // Show Processes from an eye, close the items popover, and open the Processes popover from its chip in the sheet.
          yield* Effect.promise(() => page.locator('[data-status-items-eye="processes.running"]').tap())
          yield* wait(page.locator('[data-statusbar] [data-ui-item="processes.running"]'))
          yield* pressKey(page, 'Escape')
          yield* wait(page.locator('[data-status-items]'), 'detached')
          if ((yield* Effect.promise(() => page.locator('#search-screen').count())) === 0) yield* openMenu(page, phone)
          yield* wait(page.locator('#search-screen [data-statusbar]'))
          const chip = page.locator('#status-item-processes-running')
          yield* wait(chip)
          yield* Effect.promise(() => chip.tap())
          yield* wait(page.locator('[data-status-rows="processes.running"][aria-busy="false"]'))
          yield* assertAlignedIcons(page, 'processes at 390')
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-shell-tip]:popover-open').count()), 0, 'a finger opens no tip')
          yield* paths.shoot(page, 'status-popovers/after/processes-390.png')

          yield* heightsAtLeast(page, '[data-status-rows] [data-status-act]', 44)
          yield* heightsAtLeast(page, '[data-status-rows] [data-status-row]', 44)
          const processesFit = yield* withinPage(page, '[data-status-rows]')
          assert.isTrue(processesFit.ok, `the processes popover fits the page: ${processesFit.detail}`)

          assert.deepStrictEqual(pageErrors, [], 'no page errors on the phone popovers')
        }).pipe(Effect.scoped),
      // Justified: one dev process per session, Chromium with touch input (CDP touch drag), and two popovers.
      180_000,
    )
  })
})
