import { assert, describe, it } from '@effect/vitest'
import type { Page, WebSocketRoute } from '@playwright/test'
import { makeNodeHttpServer } from '@notrecode/transport'
import { Clock, Effect, FileSystem, Path, Schema } from 'effect'
import { HttpServer, HttpServerResponse } from 'effect/http'
import {
  desktop,
  fill,
  git,
  openSession,
  openStatus,
  paletteRow,
  phone,
  platform,
  press,
  seeAttached,
  seeText,
  seeVisible,
  stubCli,
  type Viewport,
} from '@notrecode/web-testing'

/**
 * The sizes and places of menus, sheets, a strip's `+` and the goal row, whose content is checked in the test process
 * (`slash-skills`, `inbox-popover`, `route-chip`, `new-thread-start`, `goals`, `tab-strip`, `picker-efforts`, `vcs-follow`,
 * `r51-agents`, `force-stop`, `vcs-thread-folder`, `phone-landing`, `new-thread-start-folder`, `sidebar-top`, `discover`,
 * `discover-index`, `shell-feedback`, `composer`, `composer-keep`, `thread-top-bar`, `phone-nav` and the agent toolkit's `panel`): only a
 * real browser lays them out, cuts a line, scrolls, drags or opens a file picker. One session holds them all.
 *
 * On a desk: the slash menu sits on the composer card, the inbox opens beside the rail, a cut objective reads whole under
 * the pointer, the graph's repository list opens under its field, the thread's menu hangs from its button, the `+` ends
 * its strip, the sidebar's head and column keep DSH's widths, open and folded, and the composer takes a dragged height,
 * keeps its scroll place and wraps the files its picker gave it.
 *
 * On a phone: the bottom bar replaces the desktop's strip and status bar and steps aside for the keyboard, its corner
 * button fans out when held, the routes and the Where menu are sheets of 44 px rows, the goal's actions and the toolkit's
 * tabs are 44 px targets, a tap unfolds the objective, the graph fills the screen and a
 * dropped connection's Retry now is a 44 px target.
 *
 * On both: every effort of the model picker is whole, the agent menu keeps its height while the pointer moves, a running
 * tool leaves the composer's row inside its card with Stop on Send's seat, the agent chip is whole or its mark alone, and
 * Discover fits its pane, where a press on a card's pitch opens it and, on a phone, a switch scrolls under the title.
 */

const menu = '[role="listbox"][aria-label="Mentions and commands"]'
const row = '[data-part="start-bar-row"]'
const objective = '[data-goal-part="objective"]'
const long =
  'Ship the release notes and the changelog for 0.4: every plugin that changed since 0.3, the migration notes for the renamed settings, and a checked link for each landed change'

const strip = '[data-wb-center] [data-wb-strip]'
const graph = '#vcs-history-panel'
const levels = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']

const Added = Schema.Struct({ profileDir: Schema.String })
const Created = Schema.Struct({ id: Schema.String })

const clickOn = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().click())

const boxOf = (page: Page, selector: string) =>
  Effect.gen(function* () {
    yield* seeVisible(page, selector, 30_000)
    const box = yield* Effect.promise(() => page.locator(selector).first().boundingBox())

    return box ?? (yield* Effect.die(new Error(`${selector} has no box`)))
  })

/** The kit draws a popup first and then places it in the top layer: its box and what covers it are read after that. */
const seePlaced = (page: Page, popup: string) =>
  Effect.promise(() =>
    page.waitForFunction(
      selector => {
        const positioner = document.querySelector(selector)?.closest('[popover]')

        return positioner instanceof HTMLElement && positioner.matches(':popover-open') && positioner.style.getPropertyValue('--anchor-width') !== ''
      },
      popup,
      { timeout: 10_000 },
    ),
  )

const isTall = (page: Page, selector: string, least: number) =>
  Effect.map(boxOf(page, selector), box => assert.isAtLeast(box.height, least, `${selector} is thumb-sized`))

const neverWider = (page: Page, what: string) =>
  Effect.gen(function* () {
    const past = yield* Effect.promise(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth))
    assert.isAtMost(past, 0, `${what} does not widen the page`)
  })

/** The list sits on the card, as wide as it, and follows it while the page above settles. */
const slashMenuSitsOnTheCard = (page: Page) =>
  Effect.gen(function* () {
    yield* fill(page, '#message-draft', '/')
    yield* seeText(page, menu, '/file')
    yield* Effect.promise(() =>
      page.waitForFunction(
        selector => {
          const card = document.querySelector('[data-part="composer-card"]')?.getBoundingClientRect()
          const list = document.querySelector(selector)?.getBoundingClientRect()
          return card !== undefined && list !== undefined && Math.abs(card.width - list.width) <= 2 && Math.abs(list.bottom - card.top) <= 8
        },
        menu,
        { timeout: 5_000 },
      ),
    )
    yield* fill(page, '#message-draft', '')
    yield* Effect.promise(() => page.locator(menu).waitFor({ state: 'detached', timeout: 5_000 }))
  })

/** The objective's height, and whether its one line cuts it. */
const drawnObjective = (page: Page) =>
  Effect.promise(() =>
    page.locator(objective).evaluate(element => ({ height: element.getBoundingClientRect().height, cut: element.scrollWidth > element.clientWidth + 1 })),
  )

const openThread = (page: Page, thread: string) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.goto(`${new URL(page.url()).origin}/?thread=${thread}`))
    yield* seeAttached(page, '#connection[data-status="connected"]')
  })

const openGoal = (page: Page, viewport: Viewport, thread: string) =>
  Effect.gen(function* () {
    yield* openThread(page, thread)
    yield* openStatus(page, `[data-thread-panel="${thread}"]`, objective)
    yield* seeText(page, objective, long)
    assert.isTrue((yield* drawnObjective(page)).cut, `the ${viewport.name} cuts the objective to one line`)
  })

/** The `+` sits right after the strip's last tab, on the tabs' centre line. */
const plusEndsTheStrip = (page: Page) =>
  Effect.gen(function* () {
    const plus = yield* boxOf(page, `${strip} [data-wb-new-tab]`)
    const tab = yield* Effect.promise(() => page.locator(`${strip} [data-wb-tab]`).last().boundingBox())
    if (tab === null) return yield* Effect.die(new Error('the last tab has no box'))
    const gap = plus.x - (tab.x + tab.width)
    assert.isTrue(gap >= 0 && gap <= 8, `the + is right after the last tab: ${gap} px`)
    assert.isAtMost(Math.abs(plus.y + plus.height / 2 - (tab.y + tab.height / 2)), 1, "the + is on the tabs' centre line")
    assert.isTrue(plus.width >= 28 && plus.width <= 30, `the + is ${plus.width} px wide`)
  })

const openGraph = (page: Page) =>
  Effect.gen(function* () {
    yield* paletteRow({ page, query: 'Open VCS graph', value: 'action:panel.open:vcs-history' })
    yield* seeVisible(page, `${graph}[data-vcs="git"] [data-vcs-rows]`, 60_000)
  })

/** The agent menu's details follow the pointer without moving its rows. */
const agentMenuKeepsItsHeight = (page: Page) =>
  Effect.gen(function* () {
    yield* clickOn(page, '[data-thread-tools]:not([disabled])')
    const heightOver = (agent: string) =>
      Effect.gen(function* () {
        yield* seeVisible(page, `[data-agent-option="${agent}"]`, 20_000)
        yield* Effect.promise(() => page.locator(`[data-agent-option="${agent}"]`).first().hover())

        return (yield* boxOf(page, '[aria-label="Agent for this thread"]')).height
      })
    const long = yield* heightOver('executor')
    const short = yield* heightOver('planner')
    // The kit re-measures the room left above the anchor to the subpixel; a shifting details block moves it by a line.
    assert.isBelow(Math.abs(long - short), 1, 'hovering another profile never changes the menu height')
    yield* press(page, '[aria-label="Agent for this thread"]', 'Escape')
  })

/** How far the composer's one right seat ends from its own bar: the context column makes the window no measure. */
const seatInset = (page: Page) =>
  Effect.promise(() =>
    page.locator('[data-part="composer-seat"]').evaluate(element => {
      const bar = element.closest('[data-part="composer-bar"]')
      if (bar === null) throw new Error('The seat is not inside the composer bar')
      return bar.getBoundingClientRect().right - element.getBoundingClientRect().right
    }),
  )

/** The thread's ⋯ opens its menu under itself. */
const threadMenuHangsFromItsButton = (page: Page) =>
  Effect.gen(function* () {
    yield* clickOn(page, '#thread-menu')
    yield* Effect.promise(() =>
      page.waitForFunction(
        () => {
          const popup = document.querySelector('[data-tab-menu]')
          const button = document.querySelector('#thread-menu')?.getBoundingClientRect()
          if (popup === null || button === undefined || popup.closest('[style*="--anchor-width"]') === null) return false
          const box = popup.getBoundingClientRect()
          return box.top >= button.bottom - 1 && Math.abs(box.right - button.right) < 260
        },
        null,
        { timeout: 10_000 },
      ),
    )
    yield* Effect.promise(() => page.keyboard.press('Escape'))
    yield* Effect.promise(() => page.locator('[data-tab-menu]').waitFor({ state: 'detached', timeout: 5_000 }))
  })

/**
 * The agent chip's words are drawn whole on a desk, and left to its label on a phone, where its mark is a 44 px target:
 * never cut to a stub (dogfood 2026-12-05: "All tools" read "Al").
 */
const agentChipIsWhole = (page: Page, viewport: Viewport) =>
  Effect.gen(function* () {
    // The row settles once the model chip names its model: the agent chip shares what is left.
    yield* seeText(page, '#model-chip', 'default')
    yield* seeAttached(page, 'button[data-meter="stats"]')
    yield* seeVisible(page, '[data-thread-agent="default"] [data-thread-tools]:not([disabled]) [data-agent-glyph]')
    const chip = yield* Effect.promise(() =>
      page.getByRole('button', { name: 'Agent for this thread: Agent', exact: true }).evaluate(node => {
        const words = node.querySelector('[data-part="tools-label"]')
        const { width, height } = node.getBoundingClientRect()
        return {
          shown: (words?.getBoundingClientRect().width ?? 0) > 1,
          // Words left to the label are moved out of the flow on purpose; words in the flow narrower than they are, cut.
          cut: words instanceof HTMLElement && getComputedStyle(words).position !== 'absolute' && words.scrollWidth > words.clientWidth + 1,
          least: Math.round(Math.min(width, height)),
          tip: node.getAttribute('data-tip'),
          text: words?.textContent,
        }
      }),
    )
    assert.isFalse(chip.cut, `${viewport.name}: the chip's words are not cut`)
    assert.deepStrictEqual([chip.text, chip.tip], ['Agent', 'Agent'])
    assert.strictEqual(chip.shown, viewport.name !== 'phone', 'a desk shows the words, a phone the mark alone')
    if (viewport.name === 'phone') assert.isAtLeast(chip.least, 44, 'the mark is a 44 px target')
  })

/** What the composer's button row draws past its card's edges. */
const pastTheCard = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const card = document.querySelector('[data-part="composer-card"]')?.getBoundingClientRect()
      if (card === undefined) return ['no composer card']
      return [...document.querySelectorAll<HTMLElement>('[data-part="composer-bar"] *')]
        .filter(element => element.getClientRects().length > 0)
        .map(element => ({ element, box: element.getBoundingClientRect() }))
        .filter(({ box }) => box.width > 0 && box.height > 0 && (box.right > card.right + 1 || box.left < card.left - 1))
        .map(({ element, box }) => `${element.dataset['part'] ?? element.tagName} from ${box.left} to ${box.right}, card to ${card.right}`)
    }),
  )

/** A turn held open by a command, then stopped: its row stays in the card, and only a desk says Force stop in words. */
const runningRowStaysInTheCard = <E, R>(page: Page, viewport: Viewport, shoot: (name: string) => Effect.Effect<unknown, E, R>) =>
  Effect.gen(function* () {
    yield* seeVisible(page, '[data-part="composer-seat"] button', 30_000)
    const idle = yield* seatInset(page)
    yield* fill(page, '#message-draft', `Hang on ${viewport.name}`)
    yield* press(page, '#message-draft', 'Enter')
    yield* seeVisible(page, '[data-part="calls-head"][data-status="running"]', 60_000)
    assert.deepStrictEqual(yield* pastTheCard(page), [], 'nothing passes the composer card’s edge')
    if (viewport.name !== 'phone') {
      assert.closeTo(yield* seatInset(page), idle, 1, 'Stop takes the seat Send held inside the composer')
      // A keyboard has Alt+Enter to steer: the button of a touch screen is not drawn, and Stop waits for an empty draft.
      yield* fill(page, '#message-draft', 'and more')
      yield* seeVisible(page, '[data-part="composer-seat"] button[aria-label^="Queue for"]', 10_000)
      for (const id of ['steer', 'interrupt']) assert.isFalse(yield* Effect.promise(() => page.locator(`#${id}`).isVisible()), `a desk hides ${id}`)
    } else {
      // Words while the turn runs: a thumb has every way to send, and all of them inside the card.
      yield* fill(page, '#message-draft', 'and more')
      yield* seeVisible(page, '#steer', 10_000)
      yield* shoot('composer-chips/phone-words.png')
      assert.deepStrictEqual(yield* pastTheCard(page), [], 'nothing passes the card’s edge beside words either')
      const chip = page.locator('#model-chip')
      const mark = yield* Effect.promise(() => chip.boundingBox())
      assert.isAtLeast(mark?.width ?? 0, 44, 'the model chip keeps a thumb’s width')
      assert.notStrictEqual(yield* Effect.promise(() => chip.locator('[data-part="chip-label"]').textContent()), '', 'and its name for a screen reader')
    }
    yield* fill(page, '#message-draft', '')
    yield* clickOn(page, '#interrupt[aria-label="Stop"]')
    const force = '#interrupt[aria-label="Force stop"]'
    yield* seeVisible(page, force, 30_000)
    assert.strictEqual(yield* Effect.promise(() => page.locator(force).innerText()), viewport.name === 'phone' ? '' : 'Force stop')
    yield* clickOn(page, force)
    yield* seeAttached(page, '#run-state[data-state="cancelled"]')
  })

/** Every effort button of the picker is whole: inside it, its label not cut, at least `least` px tall. */
const effortsAreWhole = (page: Page, least: number) =>
  Effect.gen(function* () {
    yield* clickOn(page, '#model-chip')
    const choice = '#picker-list [data-value="choice:codex:deep-model"]'
    yield* seeVisible(page, choice, 30_000)
    if (least === 44) {
      // A tap picks the model and closes the sheet; reopened, its details are the picked model's.
      yield* clickOn(page, choice)
      yield* Effect.promise(() => page.locator('#model-picker').waitFor({ state: 'detached', timeout: 10_000 }))
      yield* clickOn(page, '#model-chip')
    } else yield* Effect.promise(() => page.locator(choice).hover())
    yield* seeAttached(page, '#picker-efforts [data-effort="persistent"]')
    const text = yield* Effect.promise(() =>
      page.locator(choice).evaluate(node => {
        const name = node.querySelector('[data-part="model-name"]')
        const description = node.querySelector('[data-part="model-description"]')
        return {
          name: name?.getBoundingClientRect().x,
          description: description?.getBoundingClientRect().x,
          cut: description === null || description.scrollWidth > description.clientWidth,
        }
      }),
    )
    assert.isDefined(text.description, 'the model says what it is for')
    assert.strictEqual(text.description, text.name, 'the description starts under the name')
    assert.isFalse(text.cut, 'the description is not cut')
    const buttons = yield* Effect.promise(() =>
      page.locator('#picker-efforts [data-effort]').evaluateAll(nodes =>
        nodes.map(node => {
          const box = node.getBoundingClientRect()
          const frame = document.querySelector('#model-picker')?.getBoundingClientRect()
          return {
            label: node.textContent,
            height: box.height,
            cut: node.scrollWidth > node.clientWidth,
            inside: frame !== undefined && box.left >= frame.left && box.right <= frame.right,
          }
        }),
      ),
    )
    assert.strictEqual(buttons.length, levels.length + 1, 'every level and the default')
    for (const button of buttons) {
      assert.isFalse(button.cut, `${button.label} is not cut`)
      assert.isTrue(button.inside, `${button.label} is inside the picker`)
      assert.isAtLeast(button.height, least, `${button.label} is ${least} px tall`)
    }
  })

/** DSH's 60 px rail beside a 320 px column with no edge line; folded, the head's group opens the tab strip's own row. */
const sidebarKeepsItsWidths = (page: Page) =>
  Effect.gen(function* () {
    assert.strictEqual(Math.round((yield* boxOf(page, '[data-wb-rail="left"]')).width), 60, "DSH's 60 px rail")
    assert.strictEqual(Math.round((yield* boxOf(page, '[data-wb-dock="left"]')).width), 320, 'a 320 px thread column')
    const fills = yield* Effect.promise(() =>
      page.evaluate(() =>
        ['[data-wb-dock-splitter="left"]', '[data-wb-dock="left"]'].map(selector => {
          const element = document.querySelector(selector)
          return element === null ? selector : getComputedStyle(element).backgroundColor
        }),
      ),
    )
    assert.strictEqual(fills[0], fills[1], 'the column has no right edge line: its grip wears the sidebar fill at rest')
    const open = yield* boxOf(page, '#sidebar-palette')
    assert.isAtMost(open.x + open.width, 380, 'the group ends at the sidebar’s edge')

    yield* clickOn(page, '#sidebar-toggle')
    yield* Effect.promise(() => page.locator('[data-wb-dock="left"]').waitFor({ state: 'detached', timeout: 5_000 }))
    for (const id of ['history-back', 'history-forward', 'sidebar-new-thread', 'sidebar-palette']) yield* seeVisible(page, `#${id}`, 5_000)
    assert.strictEqual(Math.round((yield* boxOf(page, '[data-wb-dock-top="left"]')).width), 60, 'the folded head is the rail’s cell')
    const lead = yield* boxOf(page, '[data-sidebar-lead]')
    const palette = yield* boxOf(page, '#sidebar-palette')
    const tab = yield* boxOf(page, `${strip} [data-wb-tab]`)
    assert.isAtMost(Math.abs(lead.y - tab.y), 4, 'the compact group sits on the tab strip’s own row')
    assert.isAtLeast(tab.x, palette.x + palette.width - 1, 'the first tab starts right after the group')
    assert.isAtMost(tab.x, 320, 'the tabs take the width the open column used to push them past')
    yield* clickOn(page, '#sidebar-toggle')
    yield* seeAttached(page, '[data-wb-dock="left"]')
  })

/** What a press meets where a switch scrolled up to Discover's sticky title overlaps it. */
const overTitle = (page: Page, selector: string) =>
  Effect.promise(() =>
    page.locator(selector).evaluate(target => {
      const header = document.querySelector('#discover [data-panel-header]')
      if (header === null) return 'no title'
      target.scrollIntoView({ block: 'start', behavior: 'instant' })
      const title = header.getBoundingClientRect()
      const box = target.getBoundingClientRect()
      const [left, right] = [Math.max(title.left, box.left), Math.min(title.right, box.right)]
      const [top, bottom] = [Math.max(title.top, box.top), Math.min(title.bottom, box.bottom)]
      if (left >= right || top >= bottom) return `no overlap: title ${JSON.stringify(title)}, switch ${JSON.stringify(box)}`
      const met = document.elementFromPoint((left + right) / 2, (top + bottom) / 2)
      return header.contains(met) ? 'title' : (met?.outerHTML.slice(0, 200) ?? 'nothing')
    }),
  )

/** Discover with a release only a catalog lists: its display options are inline or folded, and a card opens from its pitch. */
const discoverFitsItsPane = (page: Page, viewport: Viewport) =>
  Effect.gen(function* () {
    // Discover's own wide layout starts at a 960 px pane, which 1280 px less the sidebar does not leave.
    if (viewport.name !== 'phone') yield* Effect.promise(() => page.setViewportSize({ width: 1600, height: viewport.height }))
    yield* paletteRow({ page, query: 'Open Discover', value: 'action:panel.open:discover' })
    const card = '#discover-plugins li[data-plugin="sentry-triage"]'
    yield* seeVisible(page, `${card} [data-signature="unsigned"]`, 30_000)
    yield* neverWider(page, 'Discover')
    if (viewport.name === 'phone') {
      yield* seeVisible(page, '#discover-display-toggle', 5_000)
      assert.isTrue(yield* Effect.promise(() => page.locator('#discover-display').isHidden()), 'a narrow pane keeps the options folded')
      yield* clickOn(page, '#discover-display-toggle')
      yield* seeVisible(page, '#discover-display', 5_000)
      yield* press(page, '#discover-display-toggle', 'Escape')
      yield* Effect.promise(() => page.locator('#discover-display').waitFor({ state: 'hidden', timeout: 5_000 }))
      yield* clickOn(page, '#discover-filters-toggle')
      yield* seeVisible(page, '[data-part="discover-sheet"] [data-catalog-source="community"]', 5_000)
      yield* neverWider(page, 'the filter sheet')
      yield* clickOn(page, '[data-part="discover-sheet-apply"]')
    } else {
      const search = yield* boxOf(page, '#discover-search')
      const inline = yield* boxOf(page, '#discover-display')
      assert.isTrue(yield* Effect.promise(() => page.locator('#discover-display-toggle').isHidden()), 'a wide pane has no Display button')
      assert.isAtLeast(inline.x, search.x + search.width - 1, 'the display options sit right of the search')
      assert.isAtMost(Math.abs(inline.y - search.y), 16, 'the display options sit on the search row')
    }
    // The title's hit area lies over the card: a pointer press on the pitch, away from the title, opens the page.
    yield* Effect.promise(() => page.locator(`${card} p`).first().scrollIntoViewIfNeeded())
    const pitch = yield* boxOf(page, `${card} p`)
    yield* Effect.promise(() => page.mouse.click(pitch.x + pitch.width / 2, pitch.y + pitch.height / 2))
    yield* seeVisible(page, '#discover-detail', 10_000)
    if (viewport.name === 'phone') {
      // The first card and a built-in's long page both have enough below them to bring their switch up to the title.
      yield* clickOn(page, '#discover-back')
      yield* seeVisible(page, '#discover-plugins [data-toggle="activity"]')
      assert.strictEqual(yield* overTitle(page, '#discover-plugins [data-toggle="activity"]'), 'title')
      yield* clickOn(page, '#discover-open-config')
      yield* seeVisible(page, '#discover-detail[data-plugin="config"] #discover-features')
      assert.strictEqual(yield* overTitle(page, '#discover-toggle'), 'title')
    }
    yield* Effect.promise(() => page.setViewportSize({ width: viewport.width, height: viewport.height }))
  })

/** A public catalog of one unsigned release. */
/** A 1×1 PNG: twelve of them are wider than one row of the composer's rail. */
const picture = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

/** The composer's field takes the height it is dragged to and comes back to its scroll place; its rail of files wraps. */
const composerKeepsItsShape = (page: Page, thread: string) =>
  Effect.gen(function* () {
    // The height handle sits on the card's top edge, the one with the focus ring (owner, 2026-12-18).
    yield* seeAttached(page, '[data-part="composer-card"] > [data-part="composer-resize"][data-drag="ready"]')
    yield* fill(page, '#message-draft', 'short')
    const height = Effect.map(boxOf(page, '[data-part="composer-editor"]'), box => box.height)
    const short = yield* height
    const lines = (count: number) => Array.from({ length: count }, (_, index) => `line ${index + 1}`).join('\n')
    yield* fill(page, '#message-draft', lines(80))
    const tallest = yield* height
    assert.isAbove(tallest, short, 'the field grows with its draft')
    yield* fill(page, '#message-draft', 'short')
    assert.strictEqual(yield* height, short, 'and shrinks with it')
    const drag = (by: number) =>
      Effect.gen(function* () {
        const edge = yield* boxOf(page, '[data-part="composer-resize"]')
        const [x, y] = [edge.x + edge.width / 2, edge.y + edge.height / 2]
        yield* Effect.promise(async () => {
          await page.mouse.move(x, y)
          await page.mouse.down()
          await page.mouse.move(x, y - by)
          await page.mouse.up()
        })
      })
    yield* drag(40)
    assert.strictEqual(yield* height, short + 40, 'a short draft takes the dragged height')
    // The dragged height is the least it keeps: it still grows with a longer draft (owner, 2026-12-24).
    yield* fill(page, '#message-draft', lines(80))
    assert.strictEqual(yield* height, tallest, 'a longer draft grows the dragged field up to its usual ceiling')
    yield* drag(-60)
    assert.strictEqual(yield* height, tallest - 60, 'a drag down makes a long draft shorter')
    yield* fill(page, '#message-draft', '')
    yield* fill(page, '#message-draft', lines(80))
    assert.strictEqual(yield* height, tallest, 'for that draft only: the next one grows again')
    yield* fill(page, '#message-draft', 'short')
    yield* Effect.promise(() => page.locator('[data-part="composer-resize"]').dblclick())
    assert.strictEqual(yield* height, short, 'a double-click gives the height back to the draft')

    // A long draft comes back scrolled where it was after another thread and back (owner, 2026-12-18).
    yield* fill(page, '#message-draft', lines(80))
    const scrolled = yield* Effect.promise(() =>
      page.locator('#message-draft').evaluate(field => {
        field.scrollTop = Math.floor((field.scrollHeight - field.clientHeight) / 2)
        field.dispatchEvent(new Event('scroll'))
        return field.scrollTop
      }),
    )
    assert.isAbove(scrolled, 0, 'the draft overflows the field')
    yield* clickOn(page, '#sidebar-new-thread')
    yield* Effect.promise(() => page.waitForFunction(() => new URL(location.href).searchParams.get('thread') === null, null, { timeout: 10_000 }))
    // Back, not its row: a thread nothing was sent in moves to the folded Empty drafts once it is closed.
    yield* clickOn(page, '#history-back')
    yield* Effect.promise(() => page.waitForFunction(id => new URL(location.href).searchParams.get('thread') === id, thread, { timeout: 10_000 }))
    yield* Effect.promise(() =>
      page.waitForFunction(expected => document.querySelector<HTMLElement>('#message-draft')?.scrollTop === expected, scrolled, { timeout: 10_000 }),
    )

    // Twelve pictures through the `+` menu's File, which opens the browser's picker: the rail wraps instead of scrolling.
    yield* fill(page, '#message-draft', '')
    const chooser = page.waitForEvent('filechooser', { timeout: 10_000 })
    yield* clickOn(page, '[data-context-island="plus"] button')
    yield* Effect.promise(() => page.locator(`${menu} [data-mention="command"]`, { hasText: '/file' }).click())
    yield* Effect.promise(async () =>
      (await chooser).setFiles(Array.from({ length: 12 }, (_, index) => ({ name: `shot-${index + 1}.png`, mimeType: 'image/png', buffer: picture }))),
    )
    yield* Effect.promise(() => page.locator('#attachment-tray [data-part="pending-file"]').nth(11).waitFor())
    const clipped = yield* Effect.promise(() =>
      page.locator('#attachment-tray ul').evaluate(list => list.scrollWidth > list.clientWidth || list.scrollHeight > list.clientHeight),
    )
    assert.isFalse(clipped, 'the rail shows all twelve pictures')
  })

/** The phone's bottom bar: its slots, what it replaces, and the corner button that fans out when held. */
const phoneBarReplacesTheDesktopChrome = (page: Page, thread: string) =>
  Effect.gen(function* () {
    const drawn = (selector: string) => Effect.promise(() => page.locator(selector).first().isVisible())
    yield* seeVisible(page, '#phone-nav', 10_000)
    const slots = yield* Effect.promise(() =>
      page.locator('#phone-nav [data-phone-nav-item]').evaluateAll(nodes => nodes.map(node => Math.round(node.getBoundingClientRect().height))),
    )
    assert.isAtLeast(slots.length, 3, 'the bar has its slots')
    for (const height of slots) assert.isAtLeast(height, 44, 'a slot of the bar is a 44 px target')
    assert.isFalse(yield* drawn('[data-wb-switcher]'), 'no strip of open panels on a phone')
    assert.isFalse(yield* drawn('#page-statusbar'), 'no status bar along the bottom of a phone')
    // While the composer has the caret and the keyboard is up, the bar steps aside. The keyboard is the page shrinking,
    // as Android serves it.
    yield* Effect.promise(() => page.locator('#message-draft').focus())
    yield* Effect.promise(() => page.setViewportSize({ width: phone.width, height: phone.height - 300 }))
    yield* Effect.promise(() => page.locator('#phone-nav').waitFor({ state: 'hidden', timeout: 5_000 }))
    yield* Effect.promise(() => page.locator('#message-draft').blur())
    yield* Effect.promise(() => page.setViewportSize({ width: phone.width, height: phone.height }))
    yield* seeVisible(page, '#phone-nav', 5_000)

    // Hold the corner button to fan out the bound actions, let go over Search; a tap then repeats it.
    yield* clickOn(page, '#phone-nav-threads')
    yield* seeVisible(page, `#thread-list li[data-thread="${thread}"]`, 10_000)
    const middle = (selector: string) => Effect.map(boxOf(page, selector), box => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 }))
    const corner = yield* middle('#phone-nav-new')
    yield* Effect.promise(() => page.mouse.move(corner.x, corner.y))
    yield* Effect.promise(() => page.mouse.down())
    yield* seeVisible(page, '#phone-quick-menu', 5_000)
    const search = yield* middle('#phone-quick-search')
    yield* Effect.promise(() => page.mouse.move(search.x, search.y))
    yield* Effect.promise(() => page.mouse.up())
    const paletteCloses = Effect.gen(function* () {
      yield* seeVisible(page, '#palette-input', 5_000)
      yield* Effect.promise(() => page.keyboard.press('Escape'))
      yield* Effect.promise(() => page.locator('#palette-input').waitFor({ state: 'hidden', timeout: 5_000 }))
    })
    yield* paletteCloses
    yield* clickOn(page, '#phone-nav-new')
    yield* paletteCloses
    yield* seeAttached(page, '#phone-nav-new[data-quick-last="search"]')
  })

/** The page's own socket, proxied so the test can cut it. */
interface Link {
  down: boolean
  client: WebSocketRoute | undefined
}

/** A dropped connection's Retry now, on a phone. `shell-feedback` reads what the card says. */
const retryIsUnderOneThumb = (page: Page) =>
  Effect.gen(function* () {
    const link: Link = { down: false, client: undefined }
    yield* Effect.promise(() =>
      page.routeWebSocket(
        () => true,
        ws => {
          // Vite's own live-reload socket shares the page's origin: cut, it would reload the page.
          if (ws.protocols().includes('vite-hmr')) return void ws.connectToServer()
          if (link.down) return void ws.close({ code: 1011, reason: 'the network is down' })
          link.client = ws
          ws.connectToServer()
        },
      ),
    )
    // The page's next socket is the routed one.
    yield* Effect.promise(() => page.reload())
    yield* seeAttached(page, '#connection[data-status="connected"]')
    link.down = true
    yield* Effect.promise(async () => link.client?.close({ code: 1011, reason: 'the network is down' }))
    yield* isTall(page, '#connection-notice[data-status="reconnecting"] [data-connection-retry]', 44)
  })

const catalogHost = Effect.gen(function* () {
  const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
  const release = {
    id: 'sentry-triage',
    name: 'Sentry triage',
    description: 'New Sentry issues open a thread.',
    pitch: 'A new Sentry issue opens a thread with the stack trace attached.',
    source: 'github:someone/sentry-triage#v0.2.0',
    version: '0.2.0',
    tags: ['integrations'],
  }
  yield* server.serve(Effect.succeed(HttpServerResponse.text(JSON.stringify({ version: 1, plugins: [release] }), { contentType: 'application/json' })))

  return `${HttpServer.formatAddress(server.address)}/notrecode.catalog.json`
})

/**
 * Search as a screen covers the page down to the bar and is the only place the bar marks. Red-first: the screen was one
 * more item of the shell's grid, so the page moved to a row of its own and Search held the upper half; a list's own
 * search field drew over it, and the bar marked the page under it too.
 */
const searchScreenCoversThePage = (page: Page) =>
  Effect.gen(function* () {
    yield* clickOn(page, '#phone-nav-threads')
    yield* seeVisible(page, '#thread-search', 10_000)
    yield* clickOn(page, '#phone-nav-search')
    yield* seeVisible(page, '#search-screen', 20_000)
    const screen = yield* boxOf(page, '#search-screen')
    const bar = yield* boxOf(page, '#phone-nav')
    assert.deepStrictEqual([screen.x, screen.y, screen.width], [0, 0, phone.width], 'Search starts at the top of the page, edge to edge')
    assert.strictEqual(screen.height, bar.y, 'Search ends where the bar starts')
    assert.deepStrictEqual(yield* boxOf(page, '#thread-view'), screen, 'the page under it keeps its place')
    const seen = yield* Effect.promise(() =>
      page.evaluate(() => {
        const field = document.querySelector('#thread-search')?.getBoundingClientRect()
        const over = field === undefined ? null : document.elementFromPoint(field.left + field.width / 2, field.top + field.height / 2)

        return {
          inSearch: over !== null && over.closest('#search-screen') !== null,
          marked: [...document.querySelectorAll('#phone-nav [aria-current="page"]')].map(item => item.id),
        }
      }),
    )
    assert.isTrue(seen.inSearch, 'the list’s own search field is under the screen')
    assert.deepStrictEqual(seen.marked, ['phone-nav-search'], 'the bar marks Search alone')
  })

/**
 * Over an open thread a bar that folds keeps a 32 px row and draws its open 56 px over the page. Red-first: Search ended
 * at the row, so it covered the top 24 px of the bar's places.
 */
const searchScreenClearsTheFoldingBar = (page: Page) =>
  Effect.gen(function* () {
    yield* seeVisible(page, '#phone-nav[data-phone-bar-over]:not([data-hidden])', 10_000)
    yield* clickOn(page, '#phone-nav-search')
    yield* seeVisible(page, '#search-screen', 20_000)
    const screen = yield* boxOf(page, '#search-screen')
    const place = yield* boxOf(page, '#phone-nav-search')
    assert.isAtMost(screen.y + screen.height, place.y, 'Search ends above the places of the open bar')
  })

describe('web: the boxes of menus checked in process', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'menus sit on their control, a cut objective and every effort read whole, and a phone gets sheets of 44 px rows',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = path.join(yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-menu-boxes-' })), 'app')
          yield* fs.makeDirectory(project)
          yield* git(project, 'init', '--quiet', '--initial-branch=main')
          yield* git(project, 'commit', '--quiet', '--allow-empty', '-m', 'docs: the readme')
          yield* git(project, 'branch', 'release')

          // A server started without a project has no shell for the held turns; the browser itself chose no folder yet.
          // The held commands end when their gate opens, whatever a stop did to them.
          const gate = path.join(project, 'gate.open')
          yield* Effect.addFinalizer(() => Effect.ignore(fs.writeFileString(gate, '')))
          const hang = (name: string) => ({
            match: `Hang on ${name}`,
            toolCalls: [
              { id: `${name}-hang`, name: 'shell_run', params: { command: `while [ ! -e ${gate} ] && [ -d ${path.dirname(gate)} ]; do sleep 0.05; done` } },
            ],
          })
          const { open, invoke, pageErrors, paths } = yield* openSession(
            JSON.stringify([{ match: 'One', text: ['First answer.'] }, hang(desktop.name), hang(phone.name)]),
            { devArgs: ['--project', project], lastFolder: '' },
          )
          const page = yield* open(desktop)
          assert.isFalse(yield* Effect.promise(() => page.locator('#phone-nav').isVisible()), 'a wide screen draws no bottom bar')
          yield* invoke('projects.add', { path: project })
          yield* invoke('plugins.configure', { id: 'plugin-manager', config: { catalog: { sources: [{ url: yield* catalogHost, name: 'community' }] } } })

          yield* agentMenuKeepsItsHeight(page)
          yield* slashMenuSitsOnTheCard(page)
          yield* clickOn(page, '[data-context-island="plus"] button')
          yield* seeText(page, menu, 'File/file')
          // Escape, not a press at a point: the open list covers most of the page, and its Model row takes the caret.
          yield* Effect.promise(() => page.keyboard.press('Escape'))
          yield* Effect.promise(() => page.locator(menu).waitFor({ state: 'detached', timeout: 5_000 }))

          // A turn, so the thread has a route to list and the inbox a row to draw.
          yield* fill(page, '#message-draft', 'One')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'First answer.')
          const answered = page.url()
          // Before any panel opens: a panel in the left column brings its own width.
          yield* sidebarKeepsItsWidths(page)
          yield* clickOn(page, '[data-rail-foot] #open-notifications')
          yield* seePlaced(page, '[data-inbox-popover]')
          const inbox = yield* boxOf(page, '[data-inbox-popover]')
          assert.isAtLeast(inbox.x, 60, 'the inbox opens beside the rail, not over it')
          assert.isAtMost(inbox.y + inbox.height, desktop.height, 'the inbox stays inside the window')

          const { id: thread } = Schema.decodeUnknownSync(Created)(yield* invoke('threads.create', { title: 'Release', project }))
          const goal = Schema.decodeUnknownSync(Created)(yield* invoke('goals.create', { threadId: thread, objective: long, maxRounds: 5, start: false }))
          yield* invoke('goals.pause', { id: goal.id })
          yield* openGoal(page, desktop, thread)
          yield* Effect.promise(() => page.locator(objective).hover())
          yield* seeText(page, '[data-shell-tip]', long)
          // The graph reads the repository of the thread on screen, the goal's.
          yield* openGraph(page)
          const field = yield* boxOf(page, `${graph} [data-select-field="vcs-history-root"]`)
          yield* clickOn(page, `${graph} [data-select-field="vcs-history-root"]`)
          yield* seeVisible(page, '[data-select-option="vcs-history-root"][data-value="follow"]', 10_000)
          // The kit places the list under its field once it measured it.
          yield* Effect.promise(() =>
            page.waitForFunction(
              bottom => (document.querySelector('[data-select-option="vcs-history-root"]')?.getBoundingClientRect().top ?? 0) >= bottom,
              field.y + field.height,
              { timeout: 5_000 },
            ),
          )

          yield* Effect.promise(() => page.goto(answered))
          yield* seeText(page, '#messages', 'First answer.')
          yield* agentChipIsWhole(page, desktop)
          yield* paths.shoot(page, 'composer-chips/desktop.png')
          yield* threadMenuHangsFromItsButton(page)
          yield* plusEndsTheStrip(page)
          yield* clickOn(page, `${strip} [data-wb-new-tab]`)
          yield* seeVisible(page, '[data-launcher]', 20_000)
          yield* plusEndsTheStrip(page)
          yield* discoverFitsItsPane(page, desktop)
          const { id: drafted } = Schema.decodeUnknownSync(Created)(yield* invoke('threads.create', { title: 'Drafted' }))
          yield* openThread(page, drafted)
          yield* composerKeepsItsShape(page, drafted)

          for (const [key, value] of [
            ['agent-loop.agents', [{ id: 'default', tools: ['shell.run'] }]],
            ['approvals.mode', 'full-access'],
            // A command ends with a plain Stop; Force stop shows on a turn that has to finish its call first.
            ['agent-loop.steering', { interruptibleTools: [] }],
            ['web.forceStopAfter', 1],
          ] as const)
            yield* invoke('config.set', { key, value })
          // A command needs a folder: the held turns run in a thread of the project.
          const { id: held } = Schema.decodeUnknownSync(Created)(yield* invoke('threads.create', { title: 'Held', project }))
          yield* openThread(page, held)
          yield* runningRowStaysInTheCard(page, desktop, name => paths.shoot(page, name))
          yield* Effect.promise(() => page.close())

          const small = yield* open(phone)
          yield* isTall(small, `[data-thread-empty="true"] [data-landing-threads] [data-thread="${held}"]`, 44)
          yield* neverWider(small, 'the landing')
          yield* agentMenuKeepsItsHeight(small)
          yield* slashMenuSitsOnTheCard(small)
          yield* clickOn(small, `${row} [data-project-chip]`)
          yield* clickOn(small, `[data-folder-option="pick:${project}"]`)
          yield* clickOn(small, `${row} button[data-start-where]`)
          yield* isTall(small, '[data-where-option="base:release"]', 44)
          yield* isTall(small, '[data-where-refs="remote"]', 40)
          yield* isTall(small, '[data-where-option="mode:folder"]', 44)
          const where = yield* boxOf(small, '#thread-start-where-popup')
          assert.strictEqual(Math.round(where.x + where.width), phone.width, 'the Where sheet spans the phone')

          yield* Effect.promise(() => small.goto(answered))
          yield* agentChipIsWhole(small, phone)
          yield* paths.shoot(small, 'composer-chips/phone.png')
          yield* phoneBarReplacesTheDesktopChrome(small, held)
          yield* Effect.promise(() => small.goto(answered))
          yield* clickOn(small, '[data-route-sheet-trigger]')
          yield* isTall(small, '[data-route-sheet-row="0"]', 44)
          const sheet = yield* boxOf(small, '[data-route-sheet]')
          assert.isAtLeast(Math.round(sheet.y + sheet.height), phone.height - 1, 'the sheet rises from the bottom edge')
          assert.strictEqual(Math.round(sheet.width), phone.width, 'the sheet spans the phone')

          yield* openGoal(small, phone, thread)
          yield* clickOn(small, '[data-goal-action="fold"]')
          for (const action of ['edit', 'stop']) {
            const target = yield* boxOf(small, `[data-goal-action="${action}"]`)
            assert.isAtLeast(target.width, 44, `${action} is a 44 px target on a phone`)
            assert.isAtLeast(target.height, 44, `${action} is a 44 px target on a phone`)
          }
          // The row's own button is drawn lower than a thumb needs: what answers a press is 44 px high.
          const reach = yield* Effect.promise(() =>
            small.locator('[data-goal-action="resume"]').evaluate(node => {
              const box = node.getBoundingClientRect()
              const middle = box.top + box.height / 2

              return [-21, 21].every(off => node.contains(document.elementFromPoint(box.left + box.width / 2, middle + off)))
            }),
          )
          assert.isTrue(reach, 'resume is a 44 px target on a phone')
          // A tap anywhere on the row's line folds the open row (owner, 2026-12-25); the next one opens it, and focuses the
          // objective, which reads whole in place: a phone has a finger, not a mouse.
          const body = small.locator('[data-goal-part="body"]')
          yield* clickOn(small, objective)
          yield* Effect.promise(() => body.waitFor({ state: 'hidden', timeout: 5_000 }))
          const folded = yield* drawnObjective(small)
          assert.isTrue(folded.cut, 'a folded row cuts the objective to one line')
          yield* clickOn(small, objective)
          yield* Effect.promise(() => body.waitFor({ state: 'visible', timeout: 5_000 }))
          const unfolded = yield* drawnObjective(small)
          assert.isAbove(unfolded.height, folded.height, 'a tap unfolds the objective in place')
          assert.isFalse(unfolded.cut, 'the tap reads the objective whole')

          yield* paletteRow({ page: small, query: 'Open Agent toolkit', value: 'action:panel.open:agent-toolkit' })
          yield* isTall(small, '[data-agent-toolkit] [data-toolkit-tab="plugin"]', 44)
          yield* openGraph(small)
          yield* Effect.promise(() =>
            small.waitForFunction(
              width => {
                const box = document.querySelector('#vcs-history-panel[data-vcs="git"]')?.getBoundingClientRect()
                return box !== undefined && box.left === 0 && box.width === width
              },
              phone.width,
              { timeout: 30_000 },
            ),
          )
          yield* neverWider(small, 'the graph')
          yield* isTall(small, `${graph} [data-vcs-target]`, 44)
          yield* discoverFitsItsPane(small, phone)
          yield* invoke('config.set', { key: 'web.searchOpensIn', value: 'screen' })
          yield* Effect.promise(() => small.goto(answered))
          yield* seeText(small, '#messages', 'First answer.')
          yield* searchScreenCoversThePage(small)
          yield* invoke('config.set', { key: 'web.phoneBar', value: { places: ['threads', 'new', 'search'], hides: 'scroll' } })
          yield* Effect.promise(() => small.goto(answered))
          yield* seeText(small, '#messages', 'First answer.')
          yield* searchScreenClearsTheFoldingBar(small)
          yield* invoke('config.unset', { key: 'web.phoneBar' })
          yield* invoke('config.set', { key: 'web.searchOpensIn', value: 'palette' })
          yield* Effect.promise(() => small.goto(answered))
          yield* seeText(small, '#messages', 'First answer.')
          // Its own thread: the script answers a thread by its first message.
          const { id: heldOnPhone } = Schema.decodeUnknownSync(Created)(yield* invoke('threads.create', { title: 'Held on a phone', project }))
          yield* openThread(small, heldOnPhone)
          yield* runningRowStaysInTheCard(small, phone, name => paths.shoot(small, name))
          yield* retryIsUnderOneThumb(small)
          yield* Effect.promise(() => small.close())

          // Last, because a Codex account changes the routes above: a model whose own CLI reports nine efforts.
          yield* invoke('config.set', { key: 'ai-accounts.enabled', value: true })
          yield* invoke('config.set', { key: 'agent-runtimes.enabled', value: true })
          yield* invoke('config.set', { key: 'ai-accounts.cli', value: { codex: { binary: yield* stubCli('codex') } } })
          const { profileDir } = Schema.decodeUnknownSync(Added)(yield* invoke('accounts.add', { id: 'codex-1', kind: 'codex' }))
          yield* fs.writeFileString(
            path.join(profileDir, 'models_cache.json'),
            JSON.stringify({
              fetched_at: new Date(yield* Clock.currentTimeMillis).toISOString(),
              models: [
                {
                  slug: 'deep-model',
                  description: 'For multi-step coding tasks',
                  visibility: 'list',
                  supported_reasoning_levels: levels.map(effort => ({ effort })),
                },
              ],
            }),
          )
          yield* effortsAreWhole(yield* open(desktop), 32)
          yield* effortsAreWhole(yield* open(phone), 44)
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Twenty surfaces at two sizes in one real browser session, with one turn and two held ones.
      240_000,
    )
  })
})
