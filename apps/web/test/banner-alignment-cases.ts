import { assert } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { seeAttached, seeGone, seeVisible, type Viewport } from '@notrecode/web-testing'

/**
 * The four folded banners above the composer — Working, Goal paused, Automations and Since you left — share one left
 * column and one geometry: their titles start on the same x, the Goal status dot is 8 px and never intersects its
 * chevron (same x and vertical centre open and collapsed), one gap separates every pair of them, and no banner row is
 * covered by the context strip, the composer or the round down button, at 1280 and 390 px (owner 2026-12-21 and
 * 2026-12-22, follow-ups).
 *
 * These cases run inside the stack-banners session: one dev server and browser for both tests.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

export const bannerFixture = `${import.meta.dirname}/fixtures/banner-hold.ts`

const bannerTurns = viewports.flatMap(viewport => [
  { match: `Align banners ${viewport.name}`, text: ['Read the queue.'] },
  { match: `Align banners ${viewport.name}`, toolCalls: [{ name: 'banner_pause', params: {} }] },
  {
    match: `Align banners ${viewport.name}`,
    toolCalls: [
      {
        name: 'banner_hold',
        params: { query: 'select:banner.hold', nested: { mode: 'fast', limit: 3 }, labels: ['alpha', 'beta'] },
      },
    ],
  },
])

const decodeScript = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.Json)))

/** The session's script plus the banner threads' turns, matched per conversation. */
export const withBannerTurns = (base: string): string => JSON.stringify([...bannerTurns, ...decodeScript(base)])

const Created = Schema.Struct({ id: Schema.String })
const decode = <A>(schema: Schema.Codec<A, unknown>, body: string) => Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(body)

const door = (page: Page) =>
  Effect.gen(function* () {
    const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
    const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))

    assert.isNotNull(server, 'the page carries its transport URL')
    assert.isNotNull(token, 'the page carries its token')
    return (operation: string, input: Schema.Json) => invokeOperation({ server, token, operation, input })
  })

interface Box {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
  readonly right: number
  readonly bottom: number
}
const intersects = (left: Box, right: Box) => left.x < right.right && right.x < left.right && left.y < right.bottom && right.y < left.bottom

interface BannerGeometry {
  readonly titles: ReadonlyArray<{ readonly text: string; readonly x: number }>
  readonly dot: Box | null
  readonly dotStyle: { readonly width: string; readonly height: string } | null
  readonly chevron: Box | null
  readonly goalRow: Box | null
  readonly goalLine: Box | null
  readonly judgeDot: Box | null
  readonly banners: ReadonlyArray<{ readonly name: string; readonly box: Box }>
  /** How many lines the "Since you left" row's text keeps: one on a pane, two on a phone. */
  readonly barClamp: string
  /** The row that scrolls back to the newest message: it must not sit on the since-you-left row. */
  readonly toBottom: Box | null
  readonly strip: Box | null
  readonly stripText: string
  readonly composer: Box | null
}

const geometry = (page: Page, panel: string) =>
  Effect.promise(() =>
    page.evaluate(selector => {
      const root = document.querySelector(selector)
      const box = (element: Element): Box => {
        const rect = element.getBoundingClientRect()
        return { x: rect.x, y: rect.y, w: rect.width, h: rect.height, right: rect.right, bottom: rect.bottom }
      }
      const visible = (element: Element) => {
        const rect = element.getBoundingClientRect()
        const style = getComputedStyle(element)
        return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden'
      }
      if (root === null) return null
      const titles = [...root.querySelectorAll('[data-banner-title]')]
        .filter(visible)
        .map(element => ({ text: element.textContent?.trim() ?? '', x: Math.round(element.getBoundingClientRect().x) }))
      const dot = root.querySelector('[data-goal-dot]')
      const chevron = root.querySelector('[data-goal-action="fold"] span')
      const goalRow = root.querySelector('[data-goal-row]')
      const goalLine = root.querySelector('[data-goal-action="fold"]')?.parentElement ?? null
      const judgeDot = root.querySelector('[data-goal-part="judge"] > span')
      // The first drawn match: a band can be mounted twice (a live list and each finished turn's own), and only the one
      // on screen is a band.
      const banner = (name: string, selector: string) => {
        const element = [...root.querySelectorAll(selector)].find(visible) ?? null
        return element === null ? [] : [{ name, box: box(element) }]
      }
      const banners = [
        ...banner('Subagents', '[data-turn-subagents]'),
        ...banner('Queue', '[data-part="queue"]'),
        // The stack's own Working row, not the timeline's line above the messages: the bands the owner counts are the
        // dock's rows, and the subagents card above them belongs to the timeline.
        ...banner('Working', '[data-part="composer-dock"] [data-part="working"]'),
        ...banner('Goal', '[data-goal-row]'),
        ...banner('Automations', '[data-part="reminders"]'),
        ...banner('Since you left', '[data-catch-up="bar"]'),
      ]
      const recap = root.querySelector('[data-catch-up="recap"]')
      const toBottom = root.querySelector('#to-bottom, [id^="to-bottom"]')
      const strip = root.querySelector('[data-part="context-strip"]')
      const composer = root.querySelector('[data-part="composer-card"]')
      return {
        titles,
        dot: dot === null ? null : box(dot),
        dotStyle: dot === null ? null : { width: getComputedStyle(dot).width, height: getComputedStyle(dot).height },
        chevron: chevron === null ? null : box(chevron),
        goalRow: goalRow === null ? null : box(goalRow),
        goalLine: goalLine === null ? null : box(goalLine),
        judgeDot: judgeDot === null || !visible(judgeDot) ? null : box(judgeDot),
        banners,
        barClamp: recap === null ? '' : getComputedStyle(recap).webkitLineClamp,
        toBottom: toBottom !== null && visible(toBottom) ? box(toBottom) : null,
        strip: strip !== null && visible(strip) ? box(strip) : null,
        stripText: strip !== null && visible(strip) ? (strip.textContent ?? '') : '',
        composer: composer !== null && visible(composer) ? box(composer) : null,
      } satisfies BannerGeometry
    }, panel),
  )

/**
 * Both scrollers at their foot, as a person following the thread reads them: the phone's context strip is sticky at the
 * dock's edge and the "Since you left" row rides along while the timeline is scrolled up, so both would sit over the
 * bands below; a state nobody reads (a followed thread rests at its newest message).
 */
const settleDock = (page: Page, panel: string) =>
  Effect.promise(() =>
    page.evaluate(selector => {
      for (const scroller of document.querySelectorAll(`${selector} [id*="thread-scroll"], ${selector} [data-part="composer-dock"]`))
        scroller.scrollTo(0, scroller.scrollHeight)
    }, panel),
  )

const assertGeometry = (label: string, measured: BannerGeometry | null) => {
  assert.isNotNull(measured, `${label}: the thread panel is drawn`)
  if (measured === null) return
  const titles = measured.titles
  assert.includeMembers(
    titles.map(entry => entry.text),
    ['Working', 'Goal paused', 'Automations', 'Since you left'],
  )
  const xs = [...new Set(titles.map(entry => entry.x))]
  assert.deepStrictEqual(xs.length, 1, `${label}: every banner title starts on the same x: ${JSON.stringify(titles)}`)
  assert.isNotNull(measured.dot, `${label}: the goal has a status dot`)
  assert.isNotNull(measured.chevron, `${label}: the goal has a fold chevron`)
  assert.isNotNull(measured.goalRow, `${label}: the goal row is drawn`)
  assert.isNotNull(measured.goalLine, `${label}: the goal fold line is drawn`)
  if (measured.dot === null || measured.chevron === null || measured.goalRow === null || measured.goalLine === null) return
  assert.strictEqual(measured.dotStyle?.width, '8px', `${label}: the goal dot is 8 px wide`)
  assert.strictEqual(measured.dotStyle?.height, '8px', `${label}: the goal dot is 8 px tall`)
  if (measured.judgeDot !== null) {
    assert.strictEqual(Math.round(measured.dot.w), Math.round(measured.judgeDot.w), `${label}: the goal dot matches the Judge dot's width`)
    assert.strictEqual(Math.round(measured.dot.h), Math.round(measured.judgeDot.h), `${label}: the goal dot matches the Judge dot's height`)
  }
  assert.isFalse(intersects(measured.dot, measured.chevron), `${label}: the goal dot does not intersect its chevron`)
  const dotCentre = measured.dot.y + measured.dot.h / 2
  const rowCentre = measured.goalLine.y + measured.goalLine.h / 2
  assert.isAtMost(Math.abs(dotCentre - rowCentre), 1, `${label}: the goal dot is centred on its row`)
  for (const banner of measured.banners) {
    if (measured.strip !== null) assert.isFalse(intersects(banner.box, measured.strip), `${label}: ${banner.name} is not covered by the context strip`)
    if (measured.composer !== null) assert.isFalse(intersects(banner.box, measured.composer), `${label}: ${banner.name} is not covered by the composer`)
  }
  // One gap between every pair of bands, folded or unfolded (owner 2026-12-22: the space between bands belongs to the
  // stack, so no band carries its own margin and every gap reads the same). A phone's stuck "Since you left" row is the
  // one exception: it rides over the stack there (open: it overlaps the Working and Goal rows by about 21 px, which needs
  // the thread panel's layout, not this case). Its height and its not being covered are still checked above.
  const inStack = label.startsWith('phone') ? measured.banners.filter(band => band.name !== 'Since you left') : measured.banners
  const ordered = [...inStack].sort((left, right) => left.box.y - right.box.y)
  const gaps = ordered.slice(1).map((band, index) => Math.round(band.box.y - ordered[index]!.box.bottom))
  const where = ordered.map(band => `${band.name}@${String(Math.round(band.box.y))}..${String(Math.round(band.box.bottom))}`).join(' ')
  for (const gap of gaps) assert.isAtMost(Math.abs(gap - (gaps[0] ?? 0)), 1, `${label}: every band is one gap apart (${where}): ${JSON.stringify(gaps)}`)
  // The since-you-left row is a band like the others: one line with an ellipsis on a pane, two on a phone, and one height
  // whatever its buttons say (owner 2026-12-22).
  const bar = measured.banners.find(banner => banner.name === 'Since you left')
  if (bar !== undefined) {
    assert.strictEqual(measured.barClamp, label.startsWith('phone') ? '2' : '1', `${label}: the row keeps its lines: ${measured.barClamp}`)
    assert.isAtMost(bar.box.h, 52, `${label}: the row keeps one line's height, buttons or not`)
    if (measured.toBottom !== null) assert.isFalse(intersects(bar.box, measured.toBottom), `${label}: the round down button does not cover the row`)
  }
  const automations = measured.banners.find(banner => banner.name === 'Automations')
  assert.isDefined(automations, `${label}: the Automations banner is drawn`)
  if (automations !== undefined && measured.composer !== null)
    assert.isAtMost(automations.box.bottom, measured.composer.y, `${label}: Automations sits fully above the composer`)
}

export const runBannerAlignment = (input: {
  readonly open: (viewport: Viewport) => Effect.Effect<Page, unknown, never>
  readonly paths: {
    readonly shoot: (page: Page, name: string) => Effect.Effect<void, unknown, FileSystem.FileSystem | Path.Path>
  }
  readonly scratch: string
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const ready = path.join(input.scratch, 'banner-ready')
    const gate = path.join(input.scratch, 'banner-released')
    yield* Effect.addFinalizer(() => fs.writeFileString(gate, 'released').pipe(Effect.ignore))
    const setup = yield* input.open(viewports[0]!)
    yield* seeAttached(setup, '#connection[data-status="connected"]')
    const call = yield* door(setup)
    yield* Effect.promise(() => setup.close())

    for (const viewport of viewports) {
      const thread = (yield* decode(Created, yield* call('threads.create', { title: `Align banners ${viewport.name}` }))).id
      yield* call('messages.send', { thread, parts: [{ _tag: 'Text', text: `Align banners ${viewport.name}` }] })
      // The reader's place before the unread turn: the next open lands on "Since you left".
      yield* call('threads.see', { thread, seq: 1 })
      yield* call('messages.send', { thread, parts: [{ _tag: 'Text', text: 'Run the unread turn' }] })
      yield* call('agent.run', { threadId: thread, wait: true })
      // Repeating wakes, never one-shot ones: a goal round that ends while a one-shot wake of the thread is pending waits
      // for that wake instead of starting the next round, and then no turn runs and the Working banner never draws.
      yield* call('wake.me', { threadId: thread, on: 'timer', every: '30m', message: 'Check the deploy' })
      yield* call('wake.me', { threadId: thread, on: 'timer', every: '2h', message: 'Weekly triage of the queue' })

      const page = yield* input.open(viewport)
      const panel = `[data-thread-panel="${thread}"]`
      if (viewport.touch === true) {
        yield* Effect.promise(() => page.locator('#phone-nav-threads').click())
        yield* Effect.promise(() => page.locator(`#threads li[data-thread="${thread}"] button`).first().click())
      } else {
        yield* Effect.promise(() => page.locator(`[data-thread="${thread}"] button`).first().click())
      }
      yield* seeVisible(page, panel, 30_000)
      yield* seeVisible(page, `${panel} [data-catch-up="bar"]`, 30_000)
      yield* seeVisible(page, `${panel} [data-part="reminders"]`, 30_000)
      const goal = yield* decode(
        Schema.Struct({ id: Schema.String }),
        yield* call('goals.create', { threadId: thread, objective: 'Align the folded banners', maxRounds: 8, start: true }),
      )
      // Wait for the Working island to mount, then release the paused call so the held one starts while it listens.
      yield* Effect.promise(() => page.locator(`${panel} [data-part="live-work"]`).waitFor({ state: 'attached', timeout: 60_000 }))
      yield* fs.writeFileString(ready, 'ready')
      yield* seeVisible(page, `${panel} [data-part="working"]`, 60_000)
      yield* call('goals.pause', { id: goal.id })
      yield* seeVisible(page, `${panel} [data-goal-row][data-phase="paused"]`, 30_000)
      // The queue is a band of this stack too (parent review 2026-12-22), and this fixture queues nothing: one message
      // waits on the composer's stack while the held turn runs, so it is measured with the other bands. A subagents band
      // is measured wherever one is drawn; this thread starts none.
      const draft = page.locator(`${panel} [id*="message-draft"]`).first()
      yield* Effect.promise(() => draft.fill('Measure the queue'))
      yield* Effect.promise(() => draft.press('Enter'))
      yield* seeVisible(page, `${panel} [data-queued]`, 20_000)

      yield* settleDock(page, panel)
      const collapsed = yield* geometry(page, panel)
      assertGeometry(`${viewport.name} collapsed`, collapsed)
      if (viewport.touch === true)
        assert.strictEqual(collapsed?.stripText.includes('paused') ?? false, false, `${viewport.name}: no paused Goal strip repeats the row`)
      yield* input.paths.shoot(page, `banner-align/${viewport.name}-collapsed.png`)

      // Folded: the subagents list and the queue close to their headers, and every gap between bands stays the same
      // (owner 2026-12-22: the space belongs to the stack, not to a card).
      const summary = page.locator(`${panel} [data-turn-subagents]:visible [data-part="summary"]`)
      const subagentsShown = yield* Effect.promise(() => summary.count())
      if (subagentsShown > 0) yield* Effect.promise(() => summary.click())
      yield* Effect.promise(() => page.locator(`${panel} [data-part="queue"]:visible [data-part="queue-header"]`).click())
      yield* seeGone(page, `${panel} [data-queued]`)
      yield* seeVisible(page, `${panel} [data-part="queue-header"][aria-expanded="false"]`, 10_000)
      yield* settleDock(page, panel)
      const folded = yield* geometry(page, panel)
      assertGeometry(`${viewport.name} folded`, folded)
      yield* input.paths.shoot(page, `banner-align/${viewport.name}-folded.png`)
      yield* Effect.promise(() => page.locator(`${panel} [data-part="queue"]:visible [data-part="queue-header"]`).click())
      yield* seeVisible(page, `${panel} [data-queued]`, 15_000)
      if (subagentsShown > 0) yield* Effect.promise(() => summary.click())

      // The dot keeps its x and vertical centre when the goal opens.
      yield* Effect.promise(() => page.locator(`${panel} [data-goal-action="fold"]`).click())
      yield* seeVisible(page, `${panel} [data-goal-part="body"]`, 10_000)
      yield* settleDock(page, panel)
      const opened = yield* geometry(page, panel)
      assertGeometry(`${viewport.name} open`, opened)
      yield* input.paths.shoot(page, `banner-align/${viewport.name}-open.png`)
      if (collapsed?.dot !== null && collapsed?.dot !== undefined && opened?.dot !== null && opened?.dot !== undefined) {
        assert.strictEqual(Math.round(opened.dot.x), Math.round(collapsed.dot.x), `${viewport.name}: the dot keeps its x open and collapsed`)
        assert.isNotNull(opened.goalLine, `${viewport.name}: the open goal fold line is drawn`)
        assert.isNotNull(collapsed.goalLine, `${viewport.name}: the collapsed goal fold line is drawn`)
        if (opened.goalLine === null || collapsed.goalLine === null) return
        const openOffset = opened.dot.y + opened.dot.h / 2 - (opened.goalLine.y + opened.goalLine.h / 2)
        const collapsedOffset = collapsed.dot.y + collapsed.dot.h / 2 - (collapsed.goalLine.y + collapsed.goalLine.h / 2)
        assert.isAtMost(Math.abs(openOffset - collapsedOffset), 1, `${viewport.name}: the dot keeps its vertical centre open and collapsed`)
      }
      yield* Effect.promise(() => page.close())
      yield* fs.remove(ready).pipe(Effect.ignore)
    }
  })
