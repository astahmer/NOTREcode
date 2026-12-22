import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path } from 'effect'
import { fill, openSession, platform, press, seeAttached, seeText, shootInto, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * The message column never pans sideways. A thread holding every wide shape a reply can draw — an unbroken URL, an
 * inline token and a file chip, a table, a table inside a list, a code block, a diff, a quote, a diagram, a tool call's
 * long query, the owner's own long token — is measured at 1440 px, in a 400 px split pane and at 390 px:
 *
 * 1. every box the rows draw keeps its content inside the frame that draws it, and nothing pokes past the timeline's
 *    own box that is not inside a frame of its own (so nothing is clipped away unreachable);
 * 2. the timeline keeps scrolling vertically (the `clip` on the other axis must not cost the reader the timeline);
 * 3. a row too wide for the column never pans the timeline: with one appended (the generic card an undeclared plugin row
 *    gets, golden rule 16) `scrollLeft` stays 0 after a programmatic scroll, a wheel with `deltaX` and a
 *    `scrollIntoView`, at every width;
 * 4. the wide table still reaches its last column by pointer and by keyboard: real Tab presses reach the frames that
 *    overflow, and never stop at the code block or the table that fits (a scroller is a Tab stop because it overflows,
 *    not because its markup says so).
 *
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/threads/artifacts/timeline-hscroll/<pane>-<width>.webp`.
 */

/** A line nobody can wrap: `head` padded with `z` to `length` characters. */
const run = (head: string, length: number) => head + 'z'.repeat(Math.max(0, length - head.length))

/** One reply holding every shape whose content can be wider than the column. */
const wideAnswer = [
  '## Every wide shape',
  '',
  `A URL nobody wraps: https://example.com/${'a'.repeat(180)}/end`,
  '',
  `An inline token \`${run('tok-', 160)}\`, then a file chip \`src/${'c'.repeat(80)}/index.ts:42\`.`,
  '',
  '```txt',
  'const short = 1',
  '```',
  '',
  '| short one | short two |',
  '| --- | --- |',
  '| a | b |',
  '',
  '| first column | second column | third column | fourth column | fifth column | sixth column | seventh column | eighth column |',
  '| --- | --- | --- | --- | --- | --- | --- | --- |',
  `| ${run('alpha-', 60)} | ${run('beta-', 60)} | ${run('gamma-', 60)} | ${run('delta-', 60)} | ${run('epsilon-', 60)} | ${run('zeta-', 60)} | ${run('eta-', 60)} | ${run('theta-', 60)} |`,
  '',
  'A table inside a list:',
  '',
  '- one item, then its own table',
  '',
  '  | nested one | nested two | nested three | nested four | nested five | nested six |',
  '  | --- | --- | --- | --- | --- | --- |',
  `  | ${run('n1-', 50)} | ${run('n2-', 50)} | ${run('n3-', 50)} | ${run('n4-', 50)} | ${run('n5-', 50)} | ${run('n6-', 50)} |`,
  '',
  '```ts',
  `const wide = '${'d'.repeat(300)}'`,
  '```',
  '',
  '```diff',
  `- ${'e'.repeat(200)}`,
  `+ ${'f'.repeat(200)}`,
  '```',
  '',
  `> ${'a quoted line that runs on. '.repeat(12)}`,
  '',
  '```mermaid',
  'flowchart LR',
  '  A[Receive a task] --> B[Run the checks] --> C[Report]',
  '```',
  '',
  `And a closing line with \`${run('path/', 120)}\`.`,
].join('\n')

/** A tool call whose own query is longer than any column. */
const wideQuery = run('a tool whose name is long ', 160)

/** A width an inline chip's side padding may stand past its line: CSS line breaking never reserves it. */
const chipPaint = 4

const scrollerAt = '[data-part="thread-scroll"]'

interface Pane {
  readonly name: string
  readonly viewport: Viewport
  /** `center`: the thread fills the main area. `right`: it moves to the right dock, widened to about 400 px. */
  readonly dock: 'center' | 'right'
}

const panes: ReadonlyArray<Pane> = [
  { name: 'desktop', viewport: { name: 'desktop', width: 1440, height: 900 }, dock: 'center' },
  { name: 'split', viewport: { name: 'split', width: 1440, height: 900 }, dock: 'right' },
  { name: 'phone', viewport: { name: 'phone', width: 390, height: 844, touch: true }, dock: 'center' },
]

/**
 * What the timeline draws, measured: the rows whose content spills past the box that draws them, the boxes that poke
 * outside the timeline itself without a frame of their own, and whether it still scrolls vertically.
 */
const measure = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(
      ({ scroller: at, tolerance }) => {
        const scroller = document.querySelector(at)
        if (!(scroller instanceof HTMLElement)) throw new Error('no timeline scroller is drawn')
        const label = (element: Element) => {
          const source = element.getAttribute('data-notre-source') ?? element.parentElement?.getAttribute('data-notre-source') ?? ''
          const text = (element.textContent ?? '').trim().replace(/\s+/gu, ' ').slice(0, 24)
          return `<${element.localName}> ${source} "${text}" ${element.clientWidth}/${element.scrollWidth}`
        }
        /** The nearest ancestor that scrolls its own content sideways: the frame that keeps a wide row. */
        const frameOf = (element: Element) => {
          for (let each = element.parentElement; each !== null && each !== scroller; each = each.parentElement)
            if (getComputedStyle(each).overflowX !== 'visible') return each
          return null
        }
        const rows: Array<{ where: string; past: number }> = []
        const outside: Array<{ where: string; past: number }> = []
        const box = scroller.getBoundingClientRect()
        for (const element of scroller.querySelectorAll('*')) {
          if (!(element instanceof HTMLElement)) continue
          const style = getComputedStyle(element)
          if (style.display === 'contents' || element.clientWidth === 0) continue
          const framed = frameOf(element)
          // A row inside a frame scrolls inside it; a row that is itself a frame keeps what it holds.
          if (framed === null && style.overflowX === 'visible') {
            const past = element.scrollWidth - element.clientWidth
            if (past > tolerance && style.display !== 'inline') rows.push({ where: label(element), past })
          }
          if (framed !== null) continue
          const edges = element.getBoundingClientRect()
          const over = Math.max(edges.right - box.right, box.left - edges.left)
          if (over > tolerance) outside.push({ where: label(element), past: Math.round(over) })
        }
        return {
          rows: rows.sort((left, right) => right.past - left.past).slice(0, 10),
          outside: outside.sort((left, right) => right.past - left.past).slice(0, 10),
          scroll: {
            width: scroller.clientWidth,
            scrollWidth: scroller.scrollWidth,
            scrollLeft: scroller.scrollLeft,
            scrollable: scroller.scrollHeight - scroller.clientHeight,
          },
        }
      },
      { scroller: scrollerAt, tolerance: chipPaint },
    ),
  )

/** How wide the timeline's own box is. */
const paneWidth = (page: Page) => Effect.promise(() => page.evaluate(at => document.querySelector(at)?.clientWidth ?? 0, scrollerAt))

/**
 * Appends the generic row an undeclared plugin card gets — wider than any column, with no frame of its own — and answers
 * where the timeline is panned after a programmatic scroll, a wheel with `deltaX` and a `scrollIntoView`. The row is
 * removed again before anything else is measured.
 */
const panWithWideRow = (page: Page) =>
  Effect.promise(async () => {
    const inject = () =>
      page.evaluate(at => {
        const scroller = document.querySelector(at)
        if (!(scroller instanceof HTMLElement)) throw new Error('no timeline scroller is drawn')
        const row = document.createElement('div')
        row.setAttribute('data-wide-row', '')
        row.style.cssText = 'flex:none;width:2400px;height:8px'
        row.textContent = 'a wide row'
        scroller.append(row)
        scroller.scrollLeft = 0
      }, scrollerAt)
    await inject()
    const programmatic = await page.evaluate(at => {
      const scroller = document.querySelector(at)
      if (!(scroller instanceof HTMLElement)) return -1
      scroller.scrollLeft = 600
      return scroller.scrollLeft
    }, scrollerAt)
    const box = await page.locator(scrollerAt).boundingBox()
    if (box === null) throw new Error('the timeline has no box to wheel over')
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.wheel(320, 0)
    // Two frames: the compositor applies the wheel, and the second frame reads what it settled on.
    const wheeled = await page.evaluate(
      at =>
        new Promise<number>(resolve =>
          requestAnimationFrame(() =>
            requestAnimationFrame(() => {
              const scroller = document.querySelector(at)
              resolve(scroller instanceof HTMLElement ? scroller.scrollLeft : -1)
            }),
          ),
        ),
      scrollerAt,
    )
    const scrolledIntoView = await page.evaluate(at => {
      const scroller = document.querySelector(at)
      const messages = document.querySelectorAll('[data-message-id]')
      const newest = messages[messages.length - 1]
      if (!(scroller instanceof HTMLElement) || newest === undefined) return -1
      newest.scrollIntoView({ block: 'end', inline: 'end' })
      return scroller.scrollLeft
    }, scrollerAt)
    await page.evaluate(() => document.querySelector('[data-wide-row]')?.remove())
    return { programmatic, wheeled, scrolledIntoView }
  })

/** Whether the timeline still scrolls vertically: a wheel up over its middle moves it away from its newest message. */
const scrollsUp = (page: Page) =>
  Effect.promise(async () => {
    const box = await page.locator(scrollerAt).boundingBox()
    if (box === null) throw new Error('the timeline has no box to wheel over')
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.wheel(0, -400)
    const moved = await page.evaluate(
      at =>
        new Promise<number>(resolve =>
          requestAnimationFrame(() =>
            requestAnimationFrame(() => {
              const scroller = document.querySelector(at)
              if (!(scroller instanceof HTMLElement)) return resolve(-1)
              // The timeline is a column-reverse scroll box: reading back in time is a scroll away from 0.
              resolve(Math.abs(scroller.scrollTop))
            }),
          ),
        ),
      scrollerAt,
    )
    await page.evaluate(at => {
      const scroller = document.querySelector(at)
      if (scroller instanceof HTMLElement) scroller.scrollTop = 0
    }, scrollerAt)
    return moved
  })

/**
 * The widest table in the timeline and the frame that scrolls it: by hand to its last column, then a keyboard stop of its
 * own, and a browser-driven scroll (what a find-in-page hit or `scrollIntoView` does) that moves the frame, never the
 * timeline.
 */
const tableReach = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      let widest: HTMLTableElement | null = null
      for (const table of document.querySelectorAll('[data-part="thread-scroll"] table')) {
        if (!(table instanceof HTMLTableElement)) continue
        if (widest === null || table.scrollWidth > widest.scrollWidth) widest = table
      }
      if (widest === null) return null
      let frame: HTMLElement | null = widest.parentElement
      while (frame !== null && getComputedStyle(frame).overflowX === 'visible') frame = frame.parentElement
      if (frame === null) return null
      const head = widest.querySelector('tr:first-child')
      const last = head === null ? null : head.lastElementChild
      if (last === null) return null
      const room = frame.scrollWidth - frame.clientWidth
      // By hand: the frame scrolls to its end, and the last column lands inside the frame's own box.
      frame.scrollLeft = room
      const reached = frame.scrollLeft
      const cell = last.getBoundingClientRect()
      const frameRight = frame.getBoundingClientRect().right
      // A browser-driven scroll of the last column (what a find-in-page hit does) moves the frame, not the timeline.
      frame.scrollLeft = 0
      last.scrollIntoView({ block: 'nearest', inline: 'end' })
      const intoView = frame.scrollLeft
      const after = last.getBoundingClientRect()
      return {
        room,
        reached,
        cellInside: Math.round(frameRight - cell.right),
        intoView,
        afterIntoViewInside: Math.round(frame.getBoundingClientRect().right - after.right),
      }
    }),
  )

/**
 * The frames a keyboard reaches, by real Tab presses from the composer: marks each code block and table frame with what
 * it is (its content overflows its frame or fits), presses Tab until the wide table's frame has the focus, and answers
 * every frame the walk stopped at.
 */
const tabWalk = (page: Page) =>
  Effect.promise(async () => {
    await page.evaluate(() => {
      const mark = (element: Element | null, probe: string) => element?.setAttribute('data-focus-probe', probe)
      const frameOf = (element: Element) => {
        let frame: HTMLElement | null = element.parentElement
        while (frame !== null && getComputedStyle(frame).overflowX === 'visible') frame = frame.parentElement
        return frame
      }
      const tables = [...document.querySelectorAll('[data-part="thread-scroll"] table')]
      let widest: Element | null = null
      for (const table of tables) if (widest === null || table.scrollWidth > widest.scrollWidth) widest = table
      for (const table of tables) {
        const frame = frameOf(table)
        const overflows = frame !== null && frame.scrollWidth - frame.clientWidth > 1
        mark(frame, table === widest ? 'wide-table' : overflows ? 'nested-table' : 'short-table')
      }
      for (const code of document.querySelectorAll('[data-part="thread-scroll"] pre[data-language]')) {
        if (!(code instanceof HTMLElement)) continue
        mark(code, code.scrollWidth - code.clientWidth > 1 ? 'wide-code' : 'short-code')
      }
      // The walk records where the focus lands, in order, on the root's dataset.
      const root = document.documentElement
      root.dataset['focusWalk'] = ''
      const record = (event: Event) => {
        const target = event.target
        if (!(target instanceof HTMLElement)) return
        const at = root.dataset['focusWalk'] ?? ''
        root.dataset['focusWalk'] = `${at}${at === '' ? '' : ','}${target.getAttribute('data-focus-probe') ?? target.localName}`
      }
      document.addEventListener('focusin', record, true)
    })
    await page.locator('#message-draft').focus()
    for (let step = 0; step < 160; step += 1) {
      await page.keyboard.press('Tab')
      const reached = await page.evaluate(() => {
        const walk = (document.documentElement.dataset['focusWalk'] ?? '').split(',')
        return walk.includes('wide-table') && walk.includes('wide-code')
      })
      if (reached) break
    }
    // The page is closed after its pane and the next walk resets the log, so the listener stays for this page's life.
    return page.evaluate(() => (document.documentElement.dataset['focusWalk'] ?? '').split(',').filter(entry => entry !== ''))
  })

describe('the timeline never pans sideways', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'every wide row keeps its content inside its own frame, at 1440 px, in a 400 px pane and at 390 px',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const project = path.resolve(import.meta.dirname, '..')
          // One pair of scripted turns per pane: a tool call whose query is wide, then the reply holding every shape.
          const script = JSON.stringify(
            panes.flatMap(pane => [
              { match: `Wide fixture ${pane.name}`, text: ['Looking it up.'], toolCalls: [{ name: 'tools_search', params: { query: wideQuery } }] },
              { match: `Wide fixture ${pane.name}`, text: [wideAnswer] },
            ]),
          )
          yield* fs.makeDirectory(path.join(project, 'artifacts', 'timeline-hscroll'), { recursive: true })
          const { open, pageErrors } = yield* openSession(script, { artifacts: path.join(project, 'artifacts') })
          const shoot = shootInto({ directory: path.join(project, 'artifacts', 'timeline-hscroll') })
          const seen: Array<string> = []
          const records: Array<{
            readonly pane: Pane
            readonly width: number
            readonly measured: Effect.Success<ReturnType<typeof measure>>
            readonly panned: Effect.Success<ReturnType<typeof panWithWideRow>>
            readonly scrolledUp: number
            readonly reach: Effect.Success<ReturnType<typeof tableReach>>
            readonly walked: ReadonlyArray<string>
          }> = []
          for (const pane of panes) {
            // A cold Vite dev server on a loaded host can take over a minute to hand the page over.
            const page = yield* open(pane.viewport, { navigationTimeout: 120_000 })
            yield* fill(page, '#message-draft', `Wide fixture ${pane.name} ${run('owner-token-', 220)}`)
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#messages', 'Every wide shape')
            // The reply draws two tables (one under a list item), so the wait names the first of them.
            yield* Effect.promise(() => page.locator('[data-part="thread-scroll"] table').first().waitFor({ state: 'attached', timeout: 30_000 }))
            // A split pane: the thread moves to the right dock, whose splitter widens it to about 400 px — a box the
            // window's own breakpoints know nothing about.
            if (pane.dock === 'right') {
              yield* Effect.promise(() => page.locator('[data-wb-center] [data-wb-menu]').first().click())
              yield* Effect.promise(() => page.locator('[data-wb-center] [data-wb-action="toRight"]').first().click())
              yield* seeAttached(page, '[data-wb-dock="right"] [data-part="thread-scroll"]')
              for (let step = 0; step < 8 && (yield* paneWidth(page)) < 380; step += 1) yield* press(page, '[data-wb-dock-splitter="right"]', 'ArrowLeft')
            }
            const width = yield* paneWidth(page)
            const measured = yield* measure(page)
            yield* shoot(page, `${pane.name}-${width}.png`)
            // Every pane is measured before the first assertion, so one run reports the whole table.
            seen.push(
              `${pane.name}: pane ${width} px, timeline ${measured.scroll.scrollWidth}/${measured.scroll.width}, ` +
                `${String(measured.rows.length)} spilling rows, ${String(measured.outside.length)} boxes outside`,
              ...measured.rows.map(row => `   spills ${String(row.past)} px: ${row.where}`),
              ...measured.outside.map(box => `   outside ${String(box.past)} px: ${box.where}`),
            )
            records.push({
              pane,
              width,
              measured,
              panned: yield* panWithWideRow(page),
              scrolledUp: yield* scrollsUp(page),
              reach: yield* tableReach(page),
              walked: yield* tabWalk(page),
            })
            yield* Effect.promise(() => page.close())
          }
          const table = `timeline widths\n${seen.join('\n')}`
          for (const { pane, width, measured, panned, scrolledUp, reach, walked } of records) {
            assert.isAbove(width, 0, `${pane.name}: the timeline is drawn`)
            assert.deepStrictEqual(measured.rows, [], `${pane.name}: a row spills past the box that draws it\n${table}`)
            assert.deepStrictEqual(measured.outside, [], `${pane.name}: a box pokes out of the timeline unframed\n${table}`)
            assert.isAbove(measured.scroll.scrollable, 0, `${pane.name}: the fixture is taller than the timeline`)
            assert.isAbove(scrolledUp, 0, `${pane.name}: the timeline still scrolls the way the reader came`)
            assert.strictEqual(panned.programmatic, 0, `${pane.name}: a programmatic scrollLeft does not pan the timeline`)
            assert.strictEqual(panned.wheeled, 0, `${pane.name}: a wheel with deltaX does not pan the timeline`)
            assert.strictEqual(panned.scrolledIntoView, 0, `${pane.name}: scrollIntoView does not pan the timeline`)
            assert.isNotNull(reach, `${pane.name}: the reply draws a table inside a scrolling frame`)
            if (reach === null) continue
            assert.isAbove(reach.room, 0, `${pane.name}: the table is wider than its frame, so it scrolls at all`)
            assert.strictEqual(reach.reached, reach.room, `${pane.name}: the frame scrolls by hand to its last column`)
            assert.isAtLeast(reach.cellInside, 0, `${pane.name}: the last column lands inside the frame`)
            assert.isAbove(reach.intoView, 0, `${pane.name}: the browser scrolls the frame to its last column`)
            assert.isAtLeast(reach.afterIntoViewInside, 0, `${pane.name}: the last column lands inside the frame after it`)
            assert.include(walked.join(','), 'wide-table', `${pane.name}: Tab reaches the table's frame (${walked.join(', ')})`)
            assert.include(walked.join(','), 'wide-code', `${pane.name}: Tab reaches the wide code block's frame (${walked.join(', ')})`)
            assert.notInclude(walked, 'short-table', `${pane.name}: Tab never stops at the table that fits (${walked.join(', ')})`)
            assert.notInclude(walked, 'short-code', `${pane.name}: Tab never stops at the code block that fits (${walked.join(', ')})`)
          }
          assert.deepStrictEqual(pageErrors, [])
          yield* Effect.sync(() => console.log(table))
        }).pipe(Effect.scoped),
      // Justified: one dev server boot, Chromium, three viewports, two scripted turns each, and a dock resize per split
      // pane.
      300_000,
    )
  })
})
